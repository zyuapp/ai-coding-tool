import { execFile, type ChildProcess } from "node:child_process";
import { windowsSystemProgram } from "./program-path.js";

/**
 * Ends a child. Windows ends only the process it is asked about and has no gentler signal, so there
 * everything the child started is ended with it.
 */
export function endProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM", platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return child.kill(signal);
  if (child.pid === undefined || child.exitCode !== null) return false;
  execFile(windowsSystemProgram("taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => {
    if (error && child.exitCode === null) child.kill(signal);
  });
  return true;
}
