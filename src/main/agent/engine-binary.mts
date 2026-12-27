import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readVersion } from "../../domain/engine-version.js";
import { isBatchFile, launcherTarget, programPath, programPaths, windowsSystemProgram, type ProgramOptions } from "../program-path.js";
import type { EngineCommand } from "./engine-module.mjs";

const run = promisify(execFile);

/** Long enough for a cold binary to answer, short enough that the model menu is not held open on one. */
const VERSION_TIMEOUT_MS = 10_000;

/** Long enough for a package manager to download and replace a release. */
const UPGRADE_TIMEOUT_MS = 10 * 60_000;

/** Releases come out daily at most, so an hour old answer about the newest one is fresh enough. */
const LATEST_TTL_MS = 60 * 60_000;
const LATEST_TIMEOUT_MS = 4_000;
const HOMEBREW_INFO_TIMEOUT_MS = 10_000;

function isExecutable(candidate: string) {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** An engine's program, and the package manager's launcher it was found through on Windows. */
type FoundEngine = { file: string; launcher?: string };

/**
 * Windows package managers put a batch file on the search path, which only a command prompt can start
 * and which would read the quotes in an engine's arguments as its own. What it starts is run instead.
 */
function windowsProgram(launcher: string, { windowsPrograms = [] }: EngineCommand): string | null {
  const target = launcherTarget(launcher);
  if (!target) return null;
  if (target.toLowerCase().endsWith(".exe")) return existsSync(target) ? target : null;
  /** A script sits in its package's `bin`. */
  const folder = path.dirname(path.dirname(target));
  return windowsPrograms.map((program) => path.join(folder, program)).find((program) => existsSync(program)) ?? null;
}

function findEngine(engine: EngineCommand, options: ProgramOptions = {}): FoundEngine | undefined {
  if ((options.platform ?? process.platform) !== "win32") {
    const file = programPath(engine.command, options);
    return file ? { file } : undefined;
  }
  for (const candidate of programPaths(engine.command, options)) {
    if (!isBatchFile(candidate)) return { file: candidate };
    const file = windowsProgram(candidate, engine);
    if (file) return { file, launcher: candidate };
  }
  return undefined;
}

/**
 * Where an engine's command sits, or nothing when the user has not installed it. `adoptLoginShellPath`
 * has already given this process the search path the user's own shell has, so this finds what they
 * would get by typing the name.
 */
export function engineBinaryPath(engine: EngineCommand, options?: ProgramOptions): string | undefined {
  return findEngine(engine, options)?.file;
}

/** What the user types to install an engine on this computer. */
export function installCommand({ install, windowsInstall }: EngineCommand, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? windowsInstall : install;
}

/** How an install is brought up to date: what the user would type, and the program and arguments the app runs. */
type EngineUpdater = { command: string; file: string; args: string[] };

type HomebrewKeg = { kind: "formula" | "cask"; name: string; prefix: string };

/** `<prefix>/Cellar/<name>/<version>/…` or `<prefix>/Caskroom/<name>/<version>/…`. */
const HOMEBREW_KEG = /^(.*)\/(cellar|caskroom)\/([^/]+)\/[^/]+\//i;

function homebrewKeg(realPath: string): HomebrewKeg | null {
  const match = HOMEBREW_KEG.exec(realPath);
  if (!match) return null;
  return { kind: match[2]!.toLowerCase() === "cellar" ? "formula" : "cask", name: match[3]!, prefix: match[1]! };
}

/**
 * The npm prefix a global install of the package sits under. A package nested in another one's
 * `node_modules` belongs to a project, and one inside a mise tool other than Node is mise's.
 */
function npmPrefix(realPath: string, packageName: string): string | null {
  const index = realPath.lastIndexOf(`/lib/node_modules/${packageName}/`);
  if (index < 0 || realPath.slice(0, index).includes("/node_modules/")) return null;
  const miseTool = /\/mise\/installs\/([^/]+)\/[^/]+$/.exec(realPath.slice(0, index))?.[1];
  if (miseTool && miseTool !== "node") return null;
  return index === 0 ? "/" : realPath.slice(0, index);
}

const isMise = (filePath: string) => filePath.includes("/mise/installs/") || filePath.includes("/mise/shims/");

/** A launcher is a few lines; anything bigger is the engine itself and is not read. */
const MAX_LAUNCHER_BYTES = 16 * 1024;

/** A launcher script that runs the engine through mise (`exec mise x codex -- codex`), which mise keeps. */
function isMiseLauncher(filePath: string) {
  try {
    if (statSync(filePath).size > MAX_LAUNCHER_BYTES) return false;
    const script = readFileSync(filePath, "utf8");
    return script.startsWith("#!") && /\bmise\s+(?:x|exec)\b/.test(script);
  } catch {
    return false;
  }
}

/** The tool beside an install, which belongs to it, or the one on the search path when there is none. */
function besideOrOnPath(prefix: string, tool: string) {
  const beside = path.join(prefix, "bin", tool);
  return isExecutable(beside) ? beside : tool;
}

/** Folders a Windows package manager keeps what it installed in, which stays that manager's to update. */
const WINDOWS_MANAGED = /\/(?:winget|scoop|chocolatey)\//i;

/** The Windows half of `updaterFor`: npm's launchers sit in the folder that holds its `node_modules`. */
function windowsUpdaterFor({ command, packageName }: EngineCommand, { file, launcher }: FoundEngine): EngineUpdater | null {
  if (!launcher) return WINDOWS_MANAGED.test(file.replaceAll("\\", "/")) ? null : { command: `${command} update`, file, args: ["update"] };
  if (!launcherTarget(launcher)?.startsWith(path.join(path.dirname(launcher), "node_modules", packageName) + path.sep)) return null;
  const typed = `npm install -g ${packageName}@latest`;
  /** npm is itself a batch file. Nothing in this line comes from outside the app. */
  return { command: typed, file: process.env.ComSpec || windowsSystemProgram("cmd.exe"), args: ["/d", "/s", "/c", `${typed} --allow-scripts=${packageName}`] };
}

/**
 * How this install is brought up to date, or null when the app cannot tell and leaves it to the user.
 * Each package manager is only used on an install the path proves it made, so the app never upgrades
 * a copy it did not find. The engine's own updater covers its native install, and any other the path
 * does not place inside a package manager or a version manager.
 */
function updaterFor({ command, packageName, isNative }: EngineCommand, binaryPath: string, realPath: string): EngineUpdater | null {
  const native = { command: `${command} update`, file: binaryPath, args: ["update"] };
  /** A mise launcher can sit where the native install would, so it is ruled out first. */
  if (isMiseLauncher(realPath)) return null;
  const prefix = npmPrefix(realPath, packageName);
  if (prefix) {
    /** npm 12 skips install scripts unless allowed, and Claude Code's finishes its install. Older npm warns and goes on. */
    return { command: `npm install -g ${packageName}@latest`, file: besideOrOnPath(prefix, "npm"), args: ["install", "-g", "--prefix", prefix, `--allow-scripts=${packageName}`, `${packageName}@latest`] };
  }
  if (isMise(realPath) || isMise(binaryPath)) return null;
  if (isNative(realPath) || isNative(binaryPath)) return native;
  const keg = homebrewKeg(realPath);
  if (keg) {
    const args = keg.kind === "cask" ? ["upgrade", "--cask", keg.name] : ["upgrade", keg.name];
    return { command: ["brew", ...args].join(" "), file: besideOrOnPath(keg.prefix, "brew"), args };
  }
  return realPath.includes("/node_modules/") ? null : native;
}

export type InstalledEngine = {
  path: string;
  /** What `--version` printed, or nothing when the command would not answer. */
  version: string | null;
  /** How to bring this install up to date, or null when only the user can. */
  update: EngineUpdater | null;
  /** Where its newest release is read from: the Homebrew keg it sits in, or npm. */
  keg: HomebrewKeg | null;
};

/** What the app would run for an engine, with the version it reports. */
export async function installedEngine(binary: EngineCommand): Promise<InstalledEngine | undefined> {
  const found = findEngine(binary);
  if (!found) return undefined;
  const binaryPath = found.file;
  let realPath = binaryPath;
  try {
    realPath = realpathSync(binaryPath);
  } catch {}
  const version = await run(binaryPath, ["--version"], { timeout: VERSION_TIMEOUT_MS, windowsHide: true })
    .then(({ stdout }) => readVersion(stdout))
    .catch(() => null);
  return { path: binaryPath, version, update: process.platform === "win32" ? windowsUpdaterFor(binary, found) : updaterFor(binary, binaryPath, realPath), keg: homebrewKeg(realPath) };
}

const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
const latestReads = new Map<string, { expires: number; version: Promise<string | null> }>();

/** Asked once an hour per source, failures included, so a machine offline at launch does not ask on every read. */
function cachedLatest(key: string, read: () => Promise<string | null>): Promise<string | null> {
  const cached = latestReads.get(key);
  if (cached && cached.expires > Date.now()) return cached.version;
  const version = read().catch(() => null);
  latestReads.set(key, { expires: Date.now() + LATEST_TTL_MS, version });
  return version;
}

async function npmLatest(packageName: string): Promise<string | null> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(LATEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const { version } = await response.json() as { version?: unknown };
  return typeof version === "string" && STABLE_VERSION.test(version) ? version : null;
}

/** A cask's version can carry a build after a comma (`1.2.3,456`). */
async function homebrewLatest(keg: HomebrewKeg): Promise<string | null> {
  const { stdout } = await run(besideOrOnPath(keg.prefix, "brew"), ["info", "--json=v2", keg.name], { timeout: HOMEBREW_INFO_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const info = JSON.parse(stdout) as { formulae?: Array<{ versions?: { stable?: string } }>; casks?: Array<{ version?: string }> };
  const version = keg.kind === "formula" ? info.formulae?.[0]?.versions?.stable : info.casks?.[0]?.version?.split(",", 1)[0];
  return version && STABLE_VERSION.test(version) ? version : null;
}

/**
 * The newest release this install could move to, or null when it cannot be read. Homebrew lags npm
 * by hours, so a Homebrew install is compared with what `brew upgrade` can deliver.
 */
export function latestEngineVersion({ packageName }: EngineCommand, installed: InstalledEngine): Promise<string | null> {
  const { keg } = installed;
  if (keg) return cachedLatest(`brew:${keg.name}`, () => homebrewLatest(keg));
  return cachedLatest(`npm:${packageName}`, () => npmLatest(packageName));
}

/**
 * Brings an installed engine up to date the way the user installed it. Throws with what the command
 * said when it fails, and the command to run by hand; the caller names the engine.
 */
export async function upgradeEngine(binary: EngineCommand): Promise<void> {
  const installed = await installedEngine(binary);
  if (!installed) throw new Error(`${binary.command} is not installed.`);
  if (!installed.update) throw new Error("The app cannot tell how it was installed. Update it the way you installed it.");
  try {
    await run(installed.update.file, installed.update.args, { timeout: UPGRADE_TIMEOUT_MS, windowsHide: true });
  } catch (error) {
    /** Package managers sign off with where their log went, so the line naming the error says more than the last one. */
    const lines = ((error as { stderr?: string }).stderr ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    const output = lines.find((line) => /error/i.test(line)) ?? lines.at(-1);
    throw new Error(`${output ? `${output.replace(/[.\s]+$/, "")}. ` : ""}Run \`${installed.update.command}\` in your terminal.`);
  }
}
