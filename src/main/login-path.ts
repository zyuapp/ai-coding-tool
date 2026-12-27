import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loginShellSessionOptions } from "./platform-capabilities.js";
import { windowsSystemProgram } from "./program-path.js";

const execFileAsync = promisify(execFile);

/** Room for a shell with heavy start-up files, short enough that the window is not held back on one. */
const TIMEOUT_MS = 5_000;

/** `execFile`'s default, kept for the Linux streaming implementation below. */
const MAX_OUTPUT = 1024 * 1024;

/** Printed either side of the environment, so whatever a start-up file prints of its own is skipped. */
const MARK = "__aic_environment__";

const SHELL_ARGUMENTS = ["-ilc", `printf '${MARK}'; /usr/bin/env; printf '${MARK}'`];

/** Where a Mac keeps tools that launchd's own search path never lists, in the order a shell looks. */
function toolFolders(home: string) {
  return ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", path.join(home, ".local", "bin")];
}

/** Where Windows installers put tools, some of which never join the search path on their own. */
function windowsToolFolders(home: string) {
  const roaming = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  return [path.join(home, ".local", "bin"), path.join(roaming, "npm"), path.join(home, ".opencode", "bin")];
}

/** The folders a `reg query` of a `Path` value lists, with the variables in them filled in. */
export function searchPathFromRegistry(output: string, environment: NodeJS.ProcessEnv = process.env): string | null {
  const value = /^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(output)?.[1];
  return value ? value.replace(/%([^%;]+)%/g, (whole, name: string) => environment[name] ?? whole) : null;
}

/** Windows hands a program the search path as it stood when its parent started, so installs since then are only in the registry. */
async function windowsSearchPaths() {
  return Promise.all(["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "HKCU\\Environment"].map((key) =>
    execFileAsync(windowsSystemProgram("reg.exe"), ["query", key, "/v", "Path"], { timeout: TIMEOUT_MS, encoding: "utf8", windowsHide: true })
      .then(({ stdout }) => searchPathFromRegistry(stdout), () => null)));
}

async function installedFolders(folders: string[]) {
  return (await Promise.all(folders.map(async (folder) => ((await present(folder)) ? folder : "")))).join(path.delimiter);
}

/** The search path a shell reported, read off the `PATH=` line of the environment between the marks. */
export function searchPathFromEnvironment(output: string): string | null {
  const start = output.indexOf(MARK);
  if (start < 0) return null;
  const end = output.indexOf(MARK, start + MARK.length);
  if (end < 0) return null;
  for (const line of output.slice(start + MARK.length, end).split("\n")) {
    if (line.startsWith("PATH=")) return line.slice("PATH=".length).trim() || null;
  }
  return null;
}

/** One search path out of several, first mention winning, so the order the shell gave is the order kept. */
export function mergeSearchPaths(...paths: (string | null | undefined)[]) {
  const folders: string[] = [];
  for (const value of paths) {
    for (const folder of (value ?? "").split(path.delimiter)) {
      if (folder && !folders.includes(folder)) folders.push(folder);
    }
  }
  return folders.join(path.delimiter);
}

/**
 * `execFile` does not support its sibling `spawn` API's `detached` option. On Linux an interactive
 * shell can therefore touch the launching terminal and stop its whole process group with SIGTTIN.
 * Spawn it as a new session there, while keeping the long-standing macOS execution path untouched.
 */
async function linuxLoginShellEnvironment(shell: string) {
  return new Promise<string>((resolve) => {
    const child = spawn(shell, SHELL_ARGUMENTS, {
      ...loginShellSessionOptions("linux"),
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    let stopped = false;
    let finished = false;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(stop, TIMEOUT_MS);
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(output);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const room = MAX_OUTPUT - output.length;
      if (room > 0) output += chunk.slice(0, room);
      if (chunk.length > room) stop();
    });
    child.once("error", finish);
    child.once("close", finish);
  });
}

async function loginShellEnvironment(shell: string) {
  if (process.platform === "linux") return linuxLoginShellEnvironment(shell);
  /** Login and interactive, because a search path can be written in the files only one reads. */
  try {
    const { stdout } = await execFileAsync(shell, SHELL_ARGUMENTS, {
      timeout: TIMEOUT_MS,
      encoding: "utf8",
    });
    return stdout;
  } catch (error) {
    /** A start-up file that fails afterwards has already printed the environment, and the marks find it. */
    return String((error as { stdout?: string }).stdout ?? "");
  }
}

async function present(folder: string) {
  return access(folder).then(() => true, () => false);
}

/**
 * Gives this process the search path the user's own shell has. macOS starts an app from the Dock with
 * four system folders and nothing else, so without this every command the app runs — `gh`, and
 * whatever an agent's shell calls — is looked for where the user installed nothing.
 *
 * Every child process inherits the result, so this runs once, before the app spawns anything.
 */
export async function adoptLoginShellPath() {
  if (process.platform === "win32") {
    const [saved, installed] = await Promise.all([windowsSearchPaths(), installedFolders(windowsToolFolders(homedir()))]);
    process.env.PATH = mergeSearchPaths(process.env.PATH, ...saved, installed);
    return;
  }
  const shell = process.env.SHELL || "/bin/zsh";
  const reported = searchPathFromEnvironment(await loginShellEnvironment(shell));
  const installed = await installedFolders(toolFolders(homedir()));
  /** The shell's answer leads, what the app was started with follows, and the standard folders last. */
  process.env.PATH = mergeSearchPaths(reported, process.env.PATH, installed);
}
