import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TITLE_INSTRUCTIONS, TITLE_SCHEMA, readableImages, titleOf, titleQuestion } from "../agent/title-text.mjs";
import { codexExecutable } from "./codex-executable.mjs";
import { privateCodexHome, sharedCodexHome } from "./codex-home.mjs";
import { readHomeConfig } from "./codex-home-config.mjs";
import { toml } from "./codex-config.mjs";

/** Runs the Codex binary once with `args`, feeding `input` on stdin, and resolves when it has exited. */
export type CodexExec = (args: readonly string[], input: string, cwd: string) => Promise<void>;

const TITLE_MODEL = "gpt-6-luna";
const EXEC_TIMEOUT_MS = 60_000;

/** One-shot, read-only, ephemeral, and blind to the user's own Codex config, so a title touches nothing. */
function codexTitleArgs(schemaFile: string, outputFile: string, images: string[]) {
  return [
    "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
    "-s", "read-only",
    "-m", TITLE_MODEL,
    "-c", 'model_reasoning_effort="low"',
    "--output-schema", schemaFile,
    "--output-last-message", outputFile,
    ...images.flatMap((file) => ["-i", file]),
    "-",
  ];
}

const execCodex: CodexExec = async (args, input, cwd) => {
  // An ephemeral title can use native authentication in its original home. Its databases and logs
  // still go to private storage, prepared as for any launch so they never land where it must move
  // from; --ignore-user-config keeps unrelated user behavior out of titles.
  const privateHome = await privateCodexHome();
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: sharedCodexHome() };
  const config = await readHomeConfig(env.CODEX_HOME!);
  const secretAuth = (config.features as { secret_auth_storage?: unknown } | undefined)?.secret_auth_storage;
  const overrides = [
    ...(typeof config.cli_auth_credentials_store === "string" ? ["-c", `cli_auth_credentials_store=${toml(config.cli_auth_credentials_store)}`] : []),
    ...(typeof secretAuth === "boolean" ? ["-c", `features.secret_auth_storage=${toml(secretAuth)}`] : []),
    ...(privateHome ? ["-c", `sqlite_home=${toml(privateHome)}`, "-c", `log_dir=${toml(path.join(privateHome, "log"))}`] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(codexExecutable(), [...args.slice(0, -1), ...overrides, args.at(-1)!], { cwd, env, stdio: ["pipe", "ignore", "ignore"], timeout: EXEC_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true });
    child.on("error", reject);
    child.on("close", () => resolve());
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
};

/**
 * Names a thread from its first message and the screenshots sent with it, on Codex. The answer is
 * read back from the file `codex exec` writes its last message to, shaped by a schema that allows
 * nothing but a title.
 */
export async function suggestCodexTitle(text: string, attachments: string[] = [], exec: CodexExec = execCodex): Promise<string | null> {
  const images = await readableImages(attachments);
  if (!text.trim() && images.length === 0) return null;
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-title-"));
  try {
    const schemaFile = path.join(directory, "title.schema.json");
    const outputFile = path.join(directory, "title.json");
    await writeFile(schemaFile, JSON.stringify(TITLE_SCHEMA));
    await exec(codexTitleArgs(schemaFile, outputFile, images), `${TITLE_INSTRUCTIONS}\n\n${titleQuestion(text)}`, directory);
    return titleOf(JSON.parse(await readFile(outputFile, "utf8")));
  } catch {
    return null;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
