import { optionalText, text, type Declarations } from "./command-declaration.js";
import * as phone from "./phone-commands.js";
import { isTerminalDimension, MAX_TERMINAL_INPUT } from "./terminal.js";

/**
 * The terminal panel. Every command here is the user's own: a run may read what a shell has printed
 * but never drives one, so none of these appear in `ExternalCommand`.
 */
export type TerminalCommand =
  /**
   * A shell in the current thread's checkout, or in `cwd` when one is named. Naming a thread opens it in
   * that one's dock, beside whatever the dock shows.
   */
  | { type: "terminal.open"; taskId?: string; cwd?: string }
  | { type: "terminal.select"; terminalId: string }
  | { type: "terminal.close"; terminalId: string }
  /** A fresh shell in the same folder, in the tab of the one it replaces. */
  | { type: "terminal.restart"; terminalId: string }
  /** Keystrokes on their way to the shell, and the size it believes it has. Neither changes state. */
  | { type: "terminal.input"; terminalId: string; data: string }
  | { type: "terminal.resize"; terminalId: string; cols: number; rows: number };

const namesTerminal: phone.PhoneRule = (command) => phone.isString(command.terminalId);

export const terminalCommands = {
  "terminal.open": { fields: { taskId: optionalText, cwd: optionalText }, at: "thread", phone: phone.namesThread },
  "terminal.select": { fields: { terminalId: text }, at: "terminal" },
  "terminal.close": { fields: { terminalId: text }, at: "terminal", phone: namesTerminal },
  "terminal.restart": { fields: { terminalId: text }, at: "terminal", phone: namesTerminal },
  "terminal.input": { fields: { terminalId: text, data: (value): value is string => typeof value === "string" && value.length <= MAX_TERMINAL_INPUT }, at: "terminal", phone: namesTerminal },
  "terminal.resize": { fields: { terminalId: text, cols: isTerminalDimension, rows: isTerminalDimension }, at: "terminal", phone: namesTerminal },
} satisfies Declarations<TerminalCommand>;
