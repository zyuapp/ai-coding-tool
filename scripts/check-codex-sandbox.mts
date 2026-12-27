/**
 * Asks the installed Codex to run commands in the sandbox a thread's turn gets, and prints what each did.
 * Uses the built app, so run `npm run build` first.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const built = (file: string) => import(pathToFileURL(path.resolve("dist/main/main", file)).href);
const { sandboxPolicy } = await built("codex/codex-policy.mjs") as typeof import("../src/main/codex/codex-policy.mts");
const { engineBinaryPath } = await built("agent/engine-binary.mjs") as typeof import("../src/main/agent/engine-binary.mts");
const { codexBinary } = await built("codex/codex-binary.mjs") as typeof import("../src/main/codex/codex-binary.mts");

const root = mkdtempSync(path.join(homedir(), "codex-sandbox-"));
const project = path.join(root, "project");
mkdirSync(project);
/** A Codex home of its own, so this reads and changes nothing of the user's. */
const home = path.join(root, "codex");
mkdirSync(home);
writeFileSync(path.join(root, "outside.txt"), "outside");

async function probe(flags: string[]) {
  const child = spawn(engineBinaryPath(codexBinary)!, ["app-server", "--listen", "stdio://", ...flags], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CODEX_HOME: home } });
  const waiting = new Map<number, (message: unknown) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as { id?: number };
    if (message.id !== undefined && waiting.has(message.id)) waiting.get(message.id)!(message);
    else console.log("  notice", line.slice(0, 300));
  });
  let id = 0;
  const ask = (method: string, params?: unknown) => new Promise<unknown>((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    setTimeout(() => resolve("no answer in 25 s"), 25_000);
  });
  const show = async (what: string, answer: Promise<unknown>) => console.log(`  ${what}:`, JSON.stringify(await answer)?.slice(0, 700));
  console.log("codex", flags.join(" ") || "(as is)");
  await show("initialize", ask("initialize", { clientInfo: { name: "check", title: null, version: "0" }, capabilities: { experimentalApi: true } }));
  child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
  await show("readiness", ask("windowsSandbox/readiness"));
  const run = (script: string, sandbox: "workspace-write" | "read-only") => ask("command/exec", { command: ["powershell.exe", "-NoProfile", "-Command", script], cwd: project, timeoutMs: 20_000, sandboxPolicy: sandboxPolicy(sandbox, project) });
  await show("read", run("'hello from the sandbox'", "read-only"));
  await show("write inside", run("Set-Content inside.txt yes; Get-Content inside.txt", "workspace-write"));
  await show("write outside", run("Set-Content ../leaked.txt yes", "workspace-write"));
  console.log("  inside written:", existsSync(path.join(project, "inside.txt")), " outside written:", existsSync(path.join(root, "leaked.txt")));
  child.kill();
}

await probe([]);
await probe(["-c", 'windows.sandbox="unelevated"']);
rmSync(root, { recursive: true, force: true, maxRetries: 5 });
