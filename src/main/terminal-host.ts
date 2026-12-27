import { createRequire } from "node:module";
import type { IPty } from "@lydell/node-pty";
import type { Terminal } from "@xterm/headless";
import type { TerminalDataEvent, TerminalReadOptions, TerminalScreenSnapshot, TerminalText } from "../contracts/ipc.js";
import { programPath } from "./program-path.js";
import { serializeTerminal } from "./terminal-snapshot.js";
import { terminalLineLimit, terminalTitle, withinReadBudget, type TerminalUpdate } from "../domain/terminal.js";
import { isTerminalDimension, MAX_TERMINAL_INPUT, type TerminalFit, type TerminalOutputRead, type TerminalPage, type TerminalSeen } from "../contracts/terminal.js";
import { DroppedLines, terminalPage } from "./terminal-page.js";
import { TerminalOutputBuffer } from "./terminal-output-buffer.js";
import type { TerminalPort } from "../contracts/terminal-port.js";
import type { ComputerReads } from "./computer-queries.js";
import type { DesktopEvents } from "./desktop-events.js";
import type { WindowCapability } from "./window-capability.js";

/**
 * The terminal panel's shells. This is the only place a pseudo-terminal is created, written to, or
 * killed, and the only place that keeps what one has printed.
 *
 * Output is coalesced rather than forwarded per chunk: a build printing thousands of small writes
 * would otherwise cost one IPC message each. Every flush is fed to a headless terminal here and to
 * the view at the same moment, from the same trimmed text, so what a caller reads is what the user
 * sees rather than a second, drifting copy.
 */
const FLUSH_MS = 16;
/** The most one flush carries. Anything past it is dropped from the front, with a line saying so. */
const MAX_FLUSH_BYTES = 512 * 1024;
/** How long a shell keeps the size of a phone that has stopped reading it, which reads it at least once a second. */
const FIT_MS = 8_000;
const SCROLLBACK_LINES = 5_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** The private mode a program shows and hides its cursor by. */
const CURSOR_MODE = 25;
/** The erase a program asks for to drop what has scrolled away. */
const WIPE_HISTORY = 3;

type Session = {
  id: string;
  cwd: string;
  pty: IPty | null;
  /** The read source of truth: resolves overwrites, clears, and alternate screens the way the view does. */
  screen: Terminal;
  pending: string;
  timer: NodeJS.Timeout | null;
  sequence: number;
  output: TerminalOutputBuffer | null;
  /** Reads waiting for the screen to catch up, each told when the terminal closes first. */
  readers: Set<() => void>;
  cursorHidden: boolean;
  /** The sequence by which the program last wiped the history, which numbers its lines anew. */
  wipedAt: number;
  dropped: DroppedLines;
  /** The phone view it is sized for, and the size it goes back to once that stops reading. */
  fitted: { by: string; cols: number; rows: number; timer: NodeJS.Timeout } | null;
};

const sessions = new Map<string, Session>();
type TerminalModules = { pty: typeof import("@lydell/node-pty"); xterm: typeof import("@xterm/headless") };
let modules: TerminalModules | undefined;

/** Loaded with the first terminal rather than at launch, and synchronously, so a start is never split. */
function terminalModules(): TerminalModules {
  if (modules) return modules;
  const load = createRequire(__filename);
  modules = { pty: load("@lydell/node-pty") as TerminalModules["pty"], xterm: load("@xterm/headless") as TerminalModules["xterm"] };
  return modules;
}
let publishData: (event: TerminalDataEvent) => void = () => undefined;
let publishUpdate: (update: TerminalUpdate) => void = () => undefined;

export function startTerminalHost(handlers: { onData: (event: TerminalDataEvent) => void; onUpdate: (update: TerminalUpdate) => void }) {
  publishData = handlers.onData;
  publishUpdate = handlers.onUpdate;
}

/** Every shell is killed when the window goes, so a closed window leaves no process running. */
export function stopTerminalHost() {
  for (const id of [...sessions.keys()]) closeTerminal(id);
}

/** The user's own login shell, so a terminal here has the environment their terminal app would. Windows has none to name, so there it is the PowerShell its terminal opens. */
function shellCommand(): { file: string; args: string[] } {
  if (process.platform === "win32") {
    const powershell = programPath("pwsh") ?? programPath("powershell");
    return powershell ? { file: powershell, args: ["-NoLogo"] } : { file: process.env.COMSPEC || "cmd.exe", args: [] };
  }
  const file = process.env.SHELL || "/bin/bash";
  return { file, args: ["-l"] };
}

function shellEnvironment(): Record<string, string> {
  const { ELECTRON_RUN_AS_NODE: _node, ...rest } = process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(rest)) if (value !== undefined) env[key] = value;
  return { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" };
}

function flush(session: Session) {
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  if (!session.pending) return;
  const pending = session.pending;
  session.pending = "";
  const dropped = pending.length - MAX_FLUSH_BYTES;
  const data = dropped > 0
    ? `\r\n… ${Math.round(dropped / 1024).toLocaleString()} KB of output dropped\r\n${pending.slice(dropped)}`
    : pending;
  session.screen.write(data);
  const event = { terminalId: session.id, data, sequence: ++session.sequence };
  session.output?.push(event);
  publishData(event);
}

function schedule(session: Session, chunk: string) {
  session.pending += chunk;
  if (session.timer) return;
  session.timer = setTimeout(() => flush(session), FLUSH_MS);
  session.timer.unref?.();
}

/** Idempotent: a terminal that already has a shell keeps it, so reopening the panel never restarts one. */
export function startTerminal(terminalId: string, cwd: string) {
  if (sessions.get(terminalId)) return;
  let loaded: TerminalModules;
  try {
    loaded = terminalModules();
  } catch (error) {
    publishUpdate({ terminalId, status: "exited", error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const screen = new loaded.xterm.Terminal({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS, scrollback: SCROLLBACK_LINES, allowProposedApi: true });
  const session: Session = { id: terminalId, cwd, pty: null, screen, pending: "", timer: null, sequence: 0, output: null, readers: new Set(), cursorHidden: false, wipedAt: 0, dropped: new DroppedLines(screen), fitted: null };
  sessions.set(terminalId, session);
  for (const final of ["h", "l"]) {
    screen.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
      if (params.includes(CURSOR_MODE)) session.cursorHidden = final === "l";
      return false;
    });
  }
  const wiped = () => { session.wipedAt = session.sequence; return false; };
  screen.parser.registerCsiHandler({ final: "J" }, (params) => params[0] === WIPE_HISTORY && wiped());
  screen.parser.registerEscHandler({ final: "c" }, wiped);
  const { file, args } = shellCommand();
  /** Windows titles a console with its program's path, behind "Administrator: " in an elevated one. */
  const saysNothing = (title: string) => !title || (process.platform === "win32" && title.toLowerCase().endsWith(file.toLowerCase()));
  screen.onTitleChange((title) => publishUpdate({ terminalId, title: saysNothing(title) ? terminalTitle(cwd) : title }));
  try {
    session.pty = loaded.pty.spawn(file, args, {
      name: "xterm-256color",
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd,
      env: shellEnvironment(),
    });
  } catch (error) {
    publishUpdate({ terminalId, status: "exited", error: error instanceof Error ? error.message : String(error) });
    return;
  }
  session.pty.onData((chunk) => { if (sessions.get(terminalId) === session) schedule(session, chunk); });
  session.pty.onExit(({ exitCode }) => {
    if (sessions.get(terminalId) !== session) return;
    flush(session);
    session.pty = null;
    publishUpdate({ terminalId, status: "exited", exitCode });
  });
}

export function writeTerminal(terminalId: string, data: string) {
  if (typeof data !== "string" || data.length > MAX_TERMINAL_INPUT) throw new Error("Invalid terminal input.");
  sessions.get(terminalId)?.pty?.write(data);
}

export function resizeTerminal(terminalId: string, cols: number, rows: number) {
  if (!isTerminalDimension(cols) || !isTerminalDimension(rows)) throw new Error("Invalid terminal size.");
  const session = sessions.get(terminalId);
  if (!session) return;
  if (!session.fitted) return resize(session, cols, rows);
  Object.assign(session.fitted, { cols, rows });
  /** The window has drawn itself at the size it asked for, so it is told the one the shell still has. */
  if (session.screen.cols !== cols || session.screen.rows !== rows) publishSize(session);
}

function resize(session: Session, cols: number, rows: number) {
  if (session.screen.cols === cols && session.screen.rows === rows) return;
  flush(session);
  session.screen.resize(cols, rows);
  session.pty?.resize(cols, rows);
  publishSize(session);
}

function publishSize(session: Session) {
  flush(session);
  session.sequence += 1;
  session.output?.reset();
  publishData({ terminalId: session.id, data: "", sequence: session.sequence, size: { cols: session.screen.cols, rows: session.screen.rows } });
}

/** Gives the shell a phone's size until that phone stops reading it. A second phone waits for the first to stop. */
function fitTo(session: Session, fit: TerminalFit) {
  if (session.fitted && session.fitted.by !== fit.by) return;
  const { cols, rows } = session.fitted ?? session.screen;
  if (session.fitted) clearTimeout(session.fitted.timer);
  const timer = setTimeout(() => {
    const back = session.fitted;
    session.fitted = null;
    if (back) resize(session, back.cols, back.rows);
  }, FIT_MS);
  timer.unref?.();
  session.fitted = { by: fit.by, cols, rows, timer };
  resize(session, fit.cols, fit.rows);
}

export function closeTerminal(terminalId: string) {
  const session = sessions.get(terminalId);
  if (!session) return;
  sessions.delete(terminalId);
  session.output?.wake();
  for (const gone of session.readers) gone();
  session.readers.clear();
  if (session.timer) clearTimeout(session.timer);
  if (session.fitted) clearTimeout(session.fitted.timer);
  session.pty?.kill();
  session.screen.dispose();
}

/** Reads the screen as soon as it holds everything printed so far. Null when the terminal closes first. */
function drawn<T>(session: Session, read: (sequence: number) => T): Promise<T | null> {
  flush(session);
  const sequence = session.sequence;
  return new Promise((resolve) => {
    const gone = () => resolve(null);
    session.readers.add(gone);
    session.screen.write("", () => {
      session.readers.delete(gone);
      resolve(sessions.get(session.id) === session ? read(sequence) : null);
    });
  });
}

export async function terminalSnapshot(terminalId: string): Promise<TerminalScreenSnapshot | null> {
  const session = sessions.get(terminalId);
  if (!session) return null;
  return drawn(session, (sequence) => ({ sequence, cols: session.screen.cols, rows: session.screen.rows, data: serializeTerminal(session.screen) }));
}

/** The lines a viewer has yet to see, waiting a moment for some when it has seen them all. */
export async function readTerminalPage(terminalId: string, seen?: TerminalSeen, fit?: TerminalFit): Promise<TerminalPage | null> {
  const session = sessions.get(terminalId);
  if (!session) return null;
  if (fit) fitTo(session, fit);
  session.output ??= new TerminalOutputBuffer();
  if (seen?.sequence === session.sequence) await session.output.wait();
  if (sessions.get(terminalId) !== session) return null;
  return drawn(session, (sequence) => terminalPage(session.screen, session.dropped.read(), sequence, session.cursorHidden, seen && seen.sequence >= session.wipedAt && seen.sequence <= sequence ? seen : undefined));
}

/** Only new bytes cross the paired connection. Missed output is recovered from the host's screen. */
export async function readTerminalOutput(terminalId: string, after?: number): Promise<TerminalOutputRead | null> {
  const session = sessions.get(terminalId);
  if (!session) return null;
  if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new Error("Invalid terminal sequence.");
  session.output ??= new TerminalOutputBuffer();
  if (after === session.sequence) await session.output.wait();
  if (sessions.get(terminalId) !== session) return null;
  const data = after === undefined ? null : session.output.read(after, session.sequence);
  if (data !== null) return { kind: "output", data, sequence: session.sequence, cols: session.screen.cols, rows: session.screen.rows };
  const snapshot = await terminalSnapshot(terminalId);
  return snapshot ? { kind: "snapshot", ...snapshot } : null;
}

/** Everything the terminal holds, oldest first, with the trailing blank lines a screen always has removed. */
function screenLines(screen: Terminal) {
  const buffer = screen.buffer.active;
  const lines: string[] = [];
  for (let row = 0; row < buffer.length; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/** The common unfiltered read only needs the newest rows, though `omitted` still counts them all. */
function screenTail(screen: Terminal, limit: number) {
  const buffer = screen.buffer.active;
  let end = buffer.length;
  while (end > 0 && !(buffer.getLine(end - 1)?.translateToString(true) ?? "").trim()) end -= 1;
  const lines: string[] = [];
  for (let row = Math.max(0, end - limit); row < end; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
  return { lines, total: end };
}

/**
 * Reads a terminal as plain text. Pending output is flushed first, so a read taken straight after a
 * command shows what that command printed rather than what was there before it.
 */
export async function readTerminal(terminalId: string, options: TerminalReadOptions): Promise<TerminalText | null> {
  const session = sessions.get(terminalId);
  if (!session) return null;
  flush(session);
  await new Promise<void>((resolve) => session.screen.write("", resolve));
  const match = options.match?.trim().toLowerCase();
  if (!match) {
    const tail = screenTail(session.screen, options.lines);
    const kept = withinReadBudget(tail.lines);
    return { lines: kept, omitted: tail.total - kept.length };
  }
  const all = screenLines(session.screen);
  const filtered = match ? all.filter((line) => line.toLowerCase().includes(match)) : all;
  const kept = withinReadBudget(filtered.slice(-options.lines));
  return {
    lines: kept,
    omitted: filtered.length - kept.length,
    ...(match ? { matched: filtered.length } : {}),
  };
}

/** The terminal panel's shells, which run wherever the runtime does. */
export function terminalDesktop(events: DesktopEvents, reads: ComputerReads): TerminalPort["runtime"] {
  return {
    startTerminal: async (terminalId, options) => startTerminal(terminalId, options.cwd),
    writeTerminal: async (terminalId, data) => writeTerminal(terminalId, data),
    resizeTerminal: async (terminalId, cols, rows) => resizeTerminal(terminalId, cols, rows),
    closeTerminal: async (terminalId) => closeTerminal(terminalId),
    readTerminal: (terminalId, options) => readTerminal(terminalId, { lines: terminalLineLimit(options.lines), ...(options.match ? { match: options.match } : {}) }),
    terminalPage: (terminalId, view, computerId) => reads.read({ kind: "terminal-page", terminalId, ...view }, { computer: computerId }),
    onTerminalEvent: (listener) => events.on("terminal:event", listener),
  };
}

export const terminalCapability: WindowCapability = {
  start: ({ send, events }) => startTerminalHost({
    onData: (event) => send("terminal:data", event),
    onUpdate: (update) => { events.emit("terminal:event", update); },
  }),
  stopWithWindow: stopTerminalHost,
};
