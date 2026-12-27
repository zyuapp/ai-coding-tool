import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { CLONE_TIMEOUT_MS } from "../../contracts/project-port.js";
import { endProcessTree } from "../process-tree.js";
import type { Repository } from "../../domain/repository.js";

/** As much of what Git says as an error is read from. */
const MAX_STDERR = 16 * 1024;
/** How long Git has to take its half-made folder away once told to stop. */
const STOP_MS = 5_000;

/** Destinations a clone is on its way into, so a second ask for one never runs beside the first. */
const cloning = new Set<string>();

/**
 * Clones into a folder that is not there yet or is empty. The address and folder reach Git as
 * arguments after `--`, never through a shell, and Git may neither ask for a sign-in, which nobody is
 * there to answer, nor follow the address onto any transport but `protocols`.
 */
export async function cloneRepository(repository: Repository, destination: string, { protocols = "https:ssh", timeoutMs = CLONE_TIMEOUT_MS } = {}): Promise<void> {
  if (cloning.has(destination)) throw new Error(`A clone into ${destination} is already going.`);
  cloning.add(destination);
  try {
    const held = await readdir(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw new Error(error.code === "ENOTDIR" ? `${destination} is not a folder.` : `${destination} cannot be read.`);
    });
    if (held.length) throw new Error(`${destination} already exists and is not empty. Name another folder, or add that one without cloning.`);
    const outcome = await runClone(repository.url, destination, protocols, timeoutMs);
    if (outcome !== null) throw new Error(cloneFailure(repository, outcome));
  } finally {
    cloning.delete(destination);
  }
}

type Failure = { missing: true } | { timedOut: true } | { stderr: string };

/** Null once cloned. Git leads a session of its own, so neither it nor ssh can reach a terminal to ask on, and all of it stops together. */
function runClone(url: string, destination: string, protocols: string, timeoutMs: number): Promise<Failure | null> {
  return new Promise((resolve) => {
    const child = spawn("git", ["clone", "--", url, destination], {
      cwd: path.parse(destination).root,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
        GCM_INTERACTIVE: "never",
        GIT_ALLOW_PROTOCOL: protocols,
      },
    });
    let stderr = "";
    let timedOut = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = (signal: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") endProcessTree(child, signal);
        else if (child.pid) process.kill(-child.pid, signal);
      } catch { /** It has already gone. */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop("SIGTERM");
      force = setTimeout(() => stop("SIGKILL"), STOP_MS);
    }, timeoutMs);
    const settle = (failure: Failure | null) => {
      clearTimeout(timer);
      clearTimeout(force);
      resolve(failure);
    };
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr = `${stderr}${text}`.slice(-MAX_STDERR); });
    child.once("error", (error: NodeJS.ErrnoException) => settle(error.code === "ENOENT" ? { missing: true } : { stderr: error.message }));
    child.once("close", (code) => settle(timedOut ? { timedOut } : code === 0 ? null : { stderr }));
  });
}

/** What Git said, in words that name the way on. Git's own words pass only once anything secret is out of them. */
export function cloneFailure({ url, host }: Pick<Repository, "url" | "host">, failure: Failure): string {
  if ("missing" in failure) return "Git is not installed or is not on the PATH.";
  if ("timedOut" in failure) return `Cloning ${url} took too long and was stopped.`;
  const { stderr } = failure;
  if (/Host key verification failed/i.test(stderr)) return `This computer does not know ${host} yet. Connect to it once with ssh there, or use the repository's https address.`;
  if (/could not read (Username|Password)|Authentication failed|Permission denied \(|Repository not found|repository '.*' not found|access denied|error: 40[134]/i.test(stderr)) {
    const signIn = host.toLowerCase() === "github.com" ? "sign in to GitHub there with gh auth login" : `give that computer access to ${host}`;
    return `${url} does not exist, or the computer cloning it has no access. If it is private, ${signIn}, then try again.`;
  }
  if (/Could not resolve host|Failed to connect|Couldn't connect|Connection (refused|timed out|reset)|Network is unreachable|Operation timed out/i.test(stderr)) return `${host} could not be reached.`;
  const said = stderr.split("\n").map((line) => line.trim()).filter((line) => /^(fatal|error):/.test(line)).at(-1) ?? "Git gave no reason.";
  return `${url} could not be cloned. ${withoutSecrets(said)}`;
}

function withoutSecrets(text: string): string {
  return text.replace(/(\w+:\/\/)[^\s/@]+@/g, "$1").replace(/\b(?:gh[a-z]_|github_pat_|glpat-)\w[\w-]*/g, "…");
}
