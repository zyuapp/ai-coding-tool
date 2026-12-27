/**
 * Starts Codex the way the app does and runs commands in the sandbox a thread's turn gets: one may
 * write in its project and must not write beside it. Uses the built app, so run `npm run build` first.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const built = (file: string) => import(pathToFileURL(path.resolve("dist/main/main", file)).href);
const { sandboxPolicy } = await built("codex/codex-policy.mjs") as typeof import("../src/main/codex/codex-policy.mts");
const { codexAppServer } = await built("codex/app-server-client.mjs") as typeof import("../src/main/codex/app-server-client.mts");

const root = mkdtempSync(path.join(homedir(), "codex-sandbox-"));
const project = path.join(root, "project");
/** Homes of its own, so this reads and changes nothing of the user's. */
const shared = path.join(root, "shared");
for (const folder of [project, shared]) mkdirSync(folder);
const command = await codexAppServer([], { cwd: project, env: { ...process.env, CODEX_HOME: shared, AICODINGTOOL_CODEX_HOME: path.join(root, "private") } });
console.log("codex", command.args.join(" "));
const child = spawn(command.executable, command.args, { cwd: command.cwd, env: command.env, stdio: ["pipe", "pipe", "inherit"] });
const ended = once(child, "exit");

const waiting = new Map<number, (message: unknown) => void>();
createInterface({ input: child.stdout }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: number };
  if (message.id !== undefined) waiting.get(message.id)?.(message);
});
let id = 0;
function ask(method: string, params?: unknown) {
  id += 1;
  const answer = new Promise<unknown>((resolve, reject) => {
    waiting.set(id, resolve);
    setTimeout(() => reject(new Error(`Codex did not answer ${method}.`)), 40_000).unref();
  });
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  return answer.then((message) => { console.log(`${method}:`, JSON.stringify(message).slice(0, 700)); });
}
const windows = process.platform === "win32";
const run = (script: string, sandbox: "workspace-write" | "read-only") =>
  ask("command/exec", { command: windows ? ["powershell.exe", "-NoProfile", "-Command", script] : ["/bin/sh", "-c", script], cwd: project, timeoutMs: 30_000, sandboxPolicy: sandboxPolicy(sandbox, project) });
const write = (file: string) => windows ? `Set-Content '${file}' yes` : `echo yes > '${file}'`;

try {
  await ask("initialize", { clientInfo: { name: "check", title: null, version: "0" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
  await run(write("read-only.txt"), "read-only");
  await run(write("inside.txt"), "workspace-write");
  await run(write("../outside.txt"), "workspace-write");
  assert.deepEqual(
    { readOnly: existsSync(path.join(project, "read-only.txt")), inside: existsSync(path.join(project, "inside.txt")), outside: existsSync(path.join(root, "outside.txt")) },
    { readOnly: false, inside: true, outside: false },
  );
  console.log("ok: commands write only where their turn may");
} finally {
  child.kill();
  await ended;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
