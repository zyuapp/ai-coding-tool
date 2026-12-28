/**
 * Starts a packaged app on an empty profile and uses it the way a person first would: adds a project,
 * works in a terminal, reads a change, sends a first message from a new worktree, has computer use fill
 * in another app, and dictates on Windows. Pictures of each step go in the output folder. Nothing it does reaches the
 * profile of an app already installed.
 *
 *   node --experimental-strip-types scripts/check-package.mts <app executable> <output folder>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { _electron, type Page } from "playwright-core";
import { checkComputerUse } from "./check-computer-use.mts";
import { checkDictation } from "./check-dictation.mts";

const [executable, output] = process.argv.slice(2);
if (!executable || !output) throw new Error("Name the app's executable and a folder for the pictures.");

const WAIT_MS = 20_000;
const SIZES = [[1440, 900], [1100, 760], [820, 640]] as const;

mkdirSync(output, { recursive: true });
/** Under the home folder, since a temporary folder can be named in the short form Windows keeps for old programs. */
const root = realpathSync.native(mkdtempSync(path.join(homedir(), "aicodingtool-check-")));
const project = path.join(root, "demo project");

function git(...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.com", ...args], { cwd: project, encoding: "utf8" });
}

mkdirSync(project);
git("init", "-b", "main");
writeFileSync(path.join(project, "hello.txt"), "first\n");
git("add", ".");
git("commit", "-m", "First");
writeFileSync(path.join(project, "hello.txt"), "second\n");

/** This script may itself run inside the app, whose own data, package and mode must not reach the one under test. */
const FROM_APP = /^(?:AICODINGTOOL_.*|ELECTRON_RUN_AS_NODE|APPIMAGE|APPDIR|CODEX_HOME|CLAUDE_CONFIG_DIR|XDG_(?:DATA|STATE|CACHE)_HOME)$/;
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && !FROM_APP.test(name))) as Record<string, string>;
const roaming = path.join(root, "AppData", "Roaming");
const local = path.join(root, "AppData", "Local");
/** Windows gives an app no data folder when the profile it names has none. */
for (const folder of [roaming, local]) mkdirSync(folder, { recursive: true });
const app = await _electron.launch({
  executablePath: path.resolve(executable),
  timeout: 60_000,
  env: { ...inherited, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, ".config"), APPDATA: roaming, LOCALAPPDATA: local },
});
app.process().stderr?.on("data", (chunk) => process.stderr.write(chunk));

const problems: string[] = [];

async function send(page: Page, command: object) {
  const result = await page.evaluate((input) => (globalThis as unknown as { workspace: { request(input: object): Promise<unknown> } }).workspace.request(input), command);
  console.log(JSON.stringify(command), "→", JSON.stringify(result)?.slice(0, 200));
}

async function until(what: string, done: () => Promise<boolean> | boolean) {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 250))) if (await done()) return;
  throw new Error(`Waited too long for ${what}.`);
}

async function picture(page: Page, name: string) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(output, `${name}.png`) });
}

async function step(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`ok: ${name}`);
  } catch (error) {
    problems.push(name);
    console.error(`FAILED: ${name}\n`, error);
  }
}

try {
  const page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
  const resize = async (width: number, height: number) => {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size.width, size.height), { width, height });
  };

  await step("the window opens", async () => {
    await page.getByText("What should").waitFor({ timeout: WAIT_MS });
    await resize(...SIZES[0]);
    await picture(page, "1-first-window");
  });
  await step("a project is added under its folder's name", async () => {
    await send(page, { type: "project.add", root: project, start: true });
    await page.getByText("demo project", { exact: true }).first().waitFor({ timeout: WAIT_MS });
    for (const [width, height] of SIZES) {
      await resize(width, height);
      await picture(page, `2-project-${width}x${height}`);
    }
    await resize(...SIZES[0]);
  });
  await step("the change in the project is shown", async () => {
    await page.getByRole("button", { name: "Changes", exact: true }).first().click();
    await page.getByText("hello.txt").first().waitFor({ timeout: WAIT_MS });
    await picture(page, "3-changes");
  });
  await step("a terminal runs a command in the project", async () => {
    await page.getByRole("button", { name: "Hide right panel" }).first().click();
    await page.getByRole("button", { name: "Terminal", exact: true }).first().click();
    const input = page.locator(".xterm-helper-textarea").first();
    await input.waitFor({ state: "attached", timeout: WAIT_MS });
    await input.focus();
    /** The answer is read from a file, since a terminal drawn on the graphics card has no text in the page. */
    const answer = path.join(root, "answer.txt");
    await page.keyboard.type("git log --format=found-%s --output=../answer.txt; git log --format=found-%s");
    await page.keyboard.press("Enter");
    await until("the command's answer", () => existsSync(answer) && readFileSync(answer, "utf8").includes("found-First"));
    await picture(page, "4-terminal");
  });
  for (const engine of ["claude", "codex"]) {
    await step(`a first message makes a worktree and reaches ${engine}`, async () => {
      const before = git("worktree", "list").trim().split("\n").length;
      await send(page, { type: "project.add", root: project, start: true });
      await send(page, { type: "task.set-model", engine });
      await send(page, { type: "task.set-worktree", worktree: true });
      await page.getByRole("textbox", { name: /^(Ask|Message)/ }).or(page.locator("textarea:not(.xterm-helper-textarea)")).last().fill("Say hello");
      await page.getByRole("button", { name: "Send task" }).click();
      await until("a worktree", () => git("worktree", "list").trim().split("\n").length > before);
      await page.waitForTimeout(6_000);
      await picture(page, `5-first-message-${engine}`);
      const thread = await page.locator("main").innerText();
      console.log(`${engine} answered:`, thread.slice(0, 600).replaceAll("\n", " | "));
    });
  }
  await step("every page of Settings opens", async () => {
    await send(page, { type: "view.set-settings-open", open: true });
    const pages = page.locator(".settings-nav button, [class*=settings] nav button");
    await pages.first().waitFor({ timeout: WAIT_MS });
    const count = await pages.count();
    assert.ok(count > 3, "Settings lists its pages");
    for (let index = 0; index < count; index += 1) {
      await pages.nth(index).click();
      const name = (await pages.nth(index).innerText()).trim();
      await picture(page, `6-settings-${name.toLowerCase().replaceAll(" ", "-")}`);
      if (name === "Engines" || name === "Computer use") console.log(`${name}:`, (await page.locator("main").last().innerText()).replaceAll("\n", " | "));
    }
  });
  await step("computer use fills in another app", async () => {
    /** What the app gives a run, asked of the running app itself. */
    const config = await app.evaluate(async ({ app: running }) => {
      const load = (process as unknown as { mainModule: NodeJS.Module }).mainModule.require.bind(process.mainModule);
      return (load(`${running.getAppPath()}/dist/main/main/computer-use-host.js`) as typeof import("../src/main/computer-use-host.ts")).computerUseForRun();
    });
    writeFileSync(path.join(output, "7-computer-use.png"), await checkComputerUse(config, root));
  });
  if (process.platform === "win32") {
    await step("dictation writes down what is said", async () => {
      await checkDictation(app, root);
      await send(page, { type: "view.set-settings-open", open: false });
      await page.getByRole("button", { name: /dictate/i }).first().waitFor({ timeout: WAIT_MS });
      await picture(page, "8-dictation");
    });
  }
} finally {
  await app.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
if (problems.length) {
  console.error("Problems:", problems);
  process.exit(1);
}
