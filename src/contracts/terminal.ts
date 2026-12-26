export type TerminalStartOptions = { cwd: string };
export type TerminalReadOptions = { lines: number; match?: string };

/** What main holds for a terminal: its lines, with no escape sequences left in them. */
export type TerminalText = {
  lines: string[];
  /** How many lines the terminal holds that the limit left out. */
  omitted: number;
  /** Set when a filter was applied, counting the lines it kept. */
  matched?: number;
};

/** Output and grid changes share a sequence, so every viewer follows the shell's current size. */
export type TerminalDataEvent = { terminalId: string; data: string; sequence: number; size?: { cols: number; rows: number } };

/** Resolved screen contents and the last live-output flush included in them. */
export type TerminalScreenSnapshot = { data: string; cols: number; rows: number; sequence: number };

/** A remote viewer first restores the screen, then reads only output after its watermark. */
export type TerminalOutputRead = TerminalScreenSnapshot & { kind: "snapshot" | "output" };

/**
 * A stretch of a line drawn one way. A color is one of the terminal's 256, by number, or "#rrggbb",
 * and is absent where the viewer's own ink or ground shows.
 */
export type TerminalRun = {
  text: string;
  /** The columns it fills, on a character that fills two or is written as several. Absent when each character fills one. */
  cells?: number;
  ink?: string;
  ground?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  struck?: boolean;
  /** Ink and ground trade places. */
  inverse?: boolean;
};

/** What a viewer already holds of a terminal, by the page it read last. */
export type TerminalSeen = { sequence: number; top: number; cols: number; alternate: boolean };

/** The size a phone reads a terminal at, kept while it reads. `by` is that one view of it, so two phones do not take turns. */
export type TerminalFit = { cols: number; rows: number; by: string };

export type TerminalCursor = { line: number; column: number };

/** A terminal's lines, drawn for a viewer that runs no terminal of its own. */
export type TerminalPage = {
  sequence: number;
  /** The line the screen starts at. Those before it have scrolled away and never change. */
  top: number;
  cols: number;
  rows: number;
  /** Whether a full-screen program is drawing, which keeps no history. */
  alternate: boolean;
  /** The line `lines` starts at. The viewer keeps those it holds before it unless `reset` is set. */
  from: number;
  lines: TerminalRun[][];
  /** Set when nothing the viewer held still stands. */
  reset: boolean;
  /** Null while the program hides it. */
  cursor: TerminalCursor | null;
  /** Whether arrow keys go as the program asked for them, and a paste between brackets. */
  applicationKeys: boolean;
  bracketedPaste: boolean;
};

export const MAX_TERMINAL_INPUT = 64 * 1024;
const MAX_TERMINAL_DIMENSION = 1_000;

export function isTerminalDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;
}

const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function isTerminalSeen(value: unknown): value is TerminalSeen {
  if (!value || typeof value !== "object") return false;
  const seen = value as TerminalSeen;
  return isIndex(seen.sequence) && isIndex(seen.top) && isTerminalDimension(seen.cols) && typeof seen.alternate === "boolean";
}

export function isTerminalFit(value: unknown): value is TerminalFit {
  if (!value || typeof value !== "object") return false;
  const fit = value as TerminalFit;
  return isTerminalDimension(fit.cols) && isTerminalDimension(fit.rows) && typeof fit.by === "string" && fit.by.length > 0 && fit.by.length <= 64;
}

export function isTerminalPage(value: unknown): value is TerminalPage | null {
  if (value === null) return true;
  if (!isTerminalSeen(value)) return false;
  const page = value as TerminalPage;
  return isTerminalDimension(page.rows) && isIndex(page.from) && typeof page.reset === "boolean"
    && typeof page.applicationKeys === "boolean" && typeof page.bracketedPaste === "boolean"
    && (page.cursor === null || isIndex(page.cursor?.line) && isIndex(page.cursor.column))
    && Array.isArray(page.lines) && page.lines.every((line) => Array.isArray(line) && line.every((run) => typeof run?.text === "string"));
}

export function isTerminalOutputRead(value: unknown): value is TerminalOutputRead | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const read = value as TerminalOutputRead;
  return (read.kind === "snapshot" || read.kind === "output") && typeof read.data === "string"
    && isTerminalDimension(read.cols) && isTerminalDimension(read.rows)
    && Number.isSafeInteger(read.sequence) && read.sequence >= 0;
}
