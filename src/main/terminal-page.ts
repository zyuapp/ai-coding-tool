import type { IBufferCell, IBufferLine, Terminal } from "@xterm/headless";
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
 * The lines a viewer has yet to see. A terminal only ever changes the lines on its screen, so a viewer
 * that says where the screen started when it last read is sent those from there on. A screen that was
 * resized or has dropped lines from its history counts its lines anew, which starts the viewer over.
 */
export function terminalPage(screen: Terminal, sequence: number, cursorHidden: boolean, seen?: TerminalSeen): TerminalPage {
  const buffer = screen.buffer.active;
  const alternate = buffer.type === "alternate";
  const top = buffer.baseY;
  const end = top + screen.rows;
  const full = !alternate && top >= (screen.options.scrollback ?? 0);
  const reset = !seen || full || seen.cols !== screen.cols || seen.alternate !== alternate || seen.top > top;
  const from = reset ? Math.max(0, end - PAGE_LINES) : Math.max(seen.top, end - PAGE_LINES);
  const lines: TerminalRun[][] = [];
  const cell = buffer.getNullCell();
  for (let row = from; row < end; row += 1) {
    const line = buffer.getLine(row);
    lines.push(line ? runsOf(line, screen.cols, cell) : []);
  }
  return {
    sequence, top, alternate, cols: screen.cols, rows: screen.rows, from, lines,
    reset: reset || from > seen.top,
    cursor: cursorHidden ? null : { line: top + buffer.cursorY, column: Math.min(buffer.cursorX, screen.cols - 1) },
    applicationKeys: screen.modes.applicationCursorKeysMode,
    bracketedPaste: screen.modes.bracketedPasteMode,
  };
}
