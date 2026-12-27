import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { windowsSystemProgram } from "./program-path.js";

export type WindowsProcess = { pid: number; parent: number; bytes: number; born: string };

/** Closes a list, and never starts a line of one. */
const END = ".";
const READ_TIMEOUT_MS = 15_000;
/** Longer than the gap between two samples, so the reader stays up while anything is watched and goes soon after. */
const IDLE_MS = 30_000;

/** Lists every process for each line it is sent, and leaves when its input closes, as it does when the app dies. */
const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "while ($null -ne [Console]::In.ReadLine()) {",
  "foreach ($p in Get-CimInstance -Query 'SELECT ProcessId,ParentProcessId,WorkingSetSize,CreationDate FROM Win32_Process') {",
  "if ($p.CreationDate) { [Console]::Out.WriteLine('' + $p.ProcessId + ' ' + $p.ParentProcessId + ' ' + $p.WorkingSetSize + ' ' + $p.CreationDate.Ticks) } }",
  `[Console]::Out.WriteLine('${END}') }`,
].join("\n");

/**
 * Windows keeps the id of a parent that is gone and hands that id to a newer process, so a parent
 * younger than its child is a stranger and is dropped.
 */
export function parseWindowsProcesses(output: string): WindowsProcess[] {
  const rows = new Map<number, WindowsProcess>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\d+) (\d+) (\d+) (\d+)$/.exec(line.trim());
    if (!match) continue;
    const row = { pid: Number(match[1]), parent: Number(match[2]), bytes: Number(match[3]), born: match[4]! };
    if (row.pid > 4 && Number.isSafeInteger(row.bytes)) rows.set(row.pid, row);
  }
  return [...rows.values()].map((row) => {
    const parent = rows.get(row.parent);
    return parent && BigInt(parent.born) > BigInt(row.born) ? { ...row, parent: 0 } : row;
  });
}

type Reader = { child: ChildProcess; output: string; waiting: { resolve: (rows: WindowsProcess[]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null };

let reader: Reader | null = null;
let idle: NodeJS.Timeout | undefined;

function retire(current: Reader, error: Error) {
  if (reader === current) reader = null;
  if (current.waiting) {
    clearTimeout(current.waiting.timer);
    current.waiting.reject(error);
    current.waiting = null;
  }
  current.child.kill();
}

/** Starting PowerShell costs far more than asking it, so one stays up for as long as samples are wanted. */
function openReader(): Reader {
  const file = path.join(path.dirname(windowsSystemProgram("cmd.exe")), "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(file, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const opened: Reader = { child, output: "", waiting: null };
  child.unref();
  child.stdin!.on("error", () => {});
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    opened.output += chunk;
    const end = /^\.\r?\n/m.exec(opened.output);
    if (!end || !opened.waiting) return;
    const rows = parseWindowsProcesses(opened.output.slice(0, end.index));
    const { resolve, timer } = opened.waiting;
    opened.output = "";
    opened.waiting = null;
    clearTimeout(timer);
    resolve(rows);
  });
  child.once("error", (error) => retire(opened, error));
  child.once("exit", () => retire(opened, new Error("Windows stopped listing processes.")));
  return opened;
}

/** Every process on this computer. One read at a time, which is how the monitor asks. */
export function readWindowsProcesses(): Promise<WindowsProcess[]> {
  const current = reader ??= openReader();
  clearTimeout(idle);
  idle = setTimeout(() => { if (reader === current && !current.waiting) current.child.stdin!.end(); }, IDLE_MS);
  idle.unref();
  return new Promise((resolve, reject) => {
    if (current.waiting) {
      reject(new Error("Processes are already being listed."));
      return;
    }
    const timer = setTimeout(() => retire(current, new Error("Windows took too long to list processes.")), READ_TIMEOUT_MS);
    timer.unref();
    current.waiting = { resolve, reject, timer };
    current.child.stdin!.write("\n");
  });
}
