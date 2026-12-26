import type { IBufferCell, IBufferLine, IMarker, Terminal } from "@xterm/headless";
import type { TerminalPage, TerminalRun, TerminalSeen } from "../contracts/terminal.js";

/** How many lines a viewer that holds none starts from. */
const PAGE_LINES = 400;

/** Everything about a cell that a run shares, as one string. */
function look(cell: IBufferCell) {
  return `${cell.getFgColorMode()},${cell.getFgColor()},${cell.getBgColorMode()},${cell.getBgColor()},${cell.isBold()},${cell.isDim()},${cell.isItalic()},${cell.isUnderline()},${cell.isStrikethrough()},${cell.isInverse()},${cell.isInvisible()}`;
}

function color(value: number, rgb: boolean, palette: boolean) {
  return rgb ? `#${value.toString(16).padStart(6, "0")}` : palette ? String(value) : undefined;
}

function runOf(cell: IBufferCell): TerminalRun {
  const ink = color(cell.getFgColor(), cell.isFgRGB(), cell.isFgPalette());
  const ground = color(cell.getBgColor(), cell.isBgRGB(), cell.isBgPalette());
  return {
    text: "",
    ...(ink === undefined ? {} : { ink }),
    ...(ground === undefined ? {} : { ground }),
    ...(cell.isBold() ? { bold: true } : {}),
    ...(cell.isDim() ? { dim: true } : {}),
    ...(cell.isItalic() ? { italic: true } : {}),
    ...(cell.isUnderline() ? { underline: true } : {}),
    ...(cell.isStrikethrough() ? { struck: true } : {}),
    ...(cell.isInverse() ? { inverse: true } : {}),
  };
}

function runsOf(line: IBufferLine, cols: number, cell: IBufferCell): TerminalRun[] {
  const runs: TerminalRun[] = [];
  let previous = "";
  for (let column = 0; column < cols; column += 1) {
    if (!line.getCell(column, cell) || cell.getWidth() === 0) continue;
    const width = cell.getWidth();
    const drawn = cell.isInvisible() ? " ".repeat(width) : cell.getChars() || " ";
    const even = width === 1 && drawn.length === 1;
    const next = look(cell);
    if (next !== previous || !even || !runs.length) runs.push(runOf(cell));
    const run = runs.at(-1)!;
    run.text += drawn;
    if (!even) run.cells = width;
    previous = even ? next : "";
  }
  const last = runs.at(-1);
  if (last && !last.ground && !last.inverse && !last.underline) last.text = last.text.trimEnd();
  return last && !last.text ? runs.slice(0, -1) : runs;
}

/**
 * Counts the lines a full history has dropped, so every line keeps its number. A marker on the last line
 * to scroll away tells how far the lines have moved up since the count was last read.
 */
export class DroppedLines {
  private count = 0;
  private mark: { line: IMarker; number: number } | null = null;

  constructor(private readonly screen: Terminal) {}

  read(): number {
    const { baseY, cursorY, type } = this.screen.buffer.active;
    if (type === "alternate") return 0;
    /** With the marked line dropped too, or none marked, the count is past every line a viewer has read to. */
    if (this.mark) this.count = this.mark.line.isDisposed ? this.mark.number + 1 : Math.max(this.count, this.mark.number - this.mark.line.line);
    else if (baseY >= (this.screen.options.scrollback ?? 0)) this.count += 1;
    this.mark?.line.dispose();
    const line = baseY > 0 ? this.screen.registerMarker(-cursorY - 1) : undefined;
    this.mark = line ? { line, number: this.count + baseY - 1 } : null;
    return this.count;
  }
}

/**
 * The lines a viewer has yet to see, `dropped` being how many the history no longer holds. A terminal
 * only ever changes the lines on its screen, so a viewer that says where the screen started when it last
 * read is sent those from there on, and none when nothing was printed since. A resized screen starts the
 * viewer over.
 */
export function terminalPage(screen: Terminal, dropped: number, sequence: number, cursorHidden: boolean, seen?: TerminalSeen): TerminalPage {
  const buffer = screen.buffer.active;
  const alternate = buffer.type === "alternate";
  const top = dropped + buffer.baseY;
  const end = top + screen.rows;
  const reset = !seen || seen.cols !== screen.cols || seen.alternate !== alternate || seen.top > top;
  const from = !reset && seen.sequence === sequence ? end : Math.max(reset ? dropped : seen.top, end - PAGE_LINES);
  const lines: TerminalRun[][] = [];
  const cell = buffer.getNullCell();
  for (let row = from - dropped; row < end - dropped; row += 1) {
    const line = buffer.getLine(row);
    lines.push(line ? runsOf(line, screen.cols, cell) : []);
  }
  return {
    sequence, top, alternate, cols: screen.cols, rows: screen.rows, from, lines,
    reset: reset || end - PAGE_LINES > seen.top,
    cursor: cursorHidden ? null : { line: top + buffer.cursorY, column: Math.min(buffer.cursorX, screen.cols - 1) },
    applicationKeys: screen.modes.applicationCursorKeysMode,
    bracketedPaste: screen.modes.bracketedPasteMode,
  };
}
