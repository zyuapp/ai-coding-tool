import { accessSync, constants, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** What a command can be called on Windows, in the order a folder is searched for it. */
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat"];

export type ProgramOptions = { platform?: NodeJS.Platform; searchPath?: string };

function isExecutable(candidate: string) {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Windows calls every file executable, so what the name ends in is what tells a program from the rest. */
function isFile(candidate: string) {
  try {
    /** An app from the Store is an alias that can be seen and started but not read. */
    return statSync(candidate).isFile();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
}

/** Every place a command sits on the search path, nearest first. */
export function* programPaths(command: string, { platform = process.platform, searchPath = process.env.PATH ?? "" }: ProgramOptions = {}): Generator<string> {
  const windows = platform === "win32";
  const names = windows && !WINDOWS_EXTENSIONS.includes(path.extname(command).toLowerCase())
    ? WINDOWS_EXTENSIONS.map((extension) => `${command}${extension}`)
    : [command];
  for (const folder of searchPath.split(path.delimiter)) {
    if (!folder) continue;
    for (const name of names) {
      const candidate = path.join(folder, name);
      if (windows ? isFile(candidate) : isExecutable(candidate)) yield candidate;
    }
  }
}

/** Where a command sits, found the way a shell finds it, or nothing when the search path has none. */
export function programPath(command: string, options?: ProgramOptions): string | undefined {
  return programPaths(command, options).next().value ?? undefined;
}

export function isBatchFile(file: string) {
  return /\.(?:cmd|bat)$/i.test(file);
}

/** A launcher is a few lines; anything bigger is a program of its own and is not read. */
const MAX_LAUNCHER_BYTES = 16 * 1024;

/** The line in a package manager's launcher that starts what it stands for. */
const LAUNCHER_TARGET = /"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/i;

/** What the batch file a Windows package manager puts on the search path starts, or null when it is some other script. */
export function launcherTarget(launcher: string): string | null {
  try {
    if (statSync(launcher).size > MAX_LAUNCHER_BYTES) return null;
    const target = LAUNCHER_TARGET.exec(readFileSync(launcher, "utf8"))?.[1];
    return target ? path.join(path.dirname(launcher), ...target.split("\\")) : null;
  } catch {
    return null;
  }
}

/** A program that comes with Windows, by its full path, so nothing on the search path stands in for it. */
export function windowsSystemProgram(name: string) {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
}

/**
 * How a command is started. Windows starts a batch file only through its command prompt, which is
 * handed each argument in quotes; no file name can hold a quote there, so one is refused.
 */
export function programLaunch(file: string, args: readonly string[], platform: NodeJS.Platform = process.platform): { file: string; args: string[]; windowsVerbatimArguments?: true } {
  if (platform !== "win32" || !isBatchFile(file)) return { file, args: [...args] };
  const words = [file, ...args];
  if (words.some((word) => /["\r\n]/.test(word))) throw new Error("That name cannot be passed to a Windows command.");
  return { file: process.env.ComSpec || windowsSystemProgram("cmd.exe"), args: ["/d", "/s", "/c", `"${words.map((word) => `"${word}"`).join(" ")}"`], windowsVerbatimArguments: true };
}
