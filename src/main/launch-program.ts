import { spawn } from "node:child_process";
import { programLaunch, programPath } from "./program-path.js";

/**
 * Starts an app and reports whether it was there. Trying to start is the probe: a missing one fails
 * with ENOENT before it can do anything, and one that exists is already opening. Windows starts a
 * batch file through its command prompt, which is always there, so the file is looked for first.
 */
export function launchProgram(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      const file = process.platform === "win32" ? programPath(command) ?? command : command;
      const { file: program, ...launch } = programLaunch(file, args);
      child = spawn(program, launch.args, { detached: true, stdio: "ignore", windowsHide: launch.windowsVerbatimArguments === true, windowsVerbatimArguments: launch.windowsVerbatimArguments });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}
