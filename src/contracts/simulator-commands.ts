import { isSimulatorInput, usesMacClipboard, type SimulatorInput } from "../domain/simulator.js";
import * as phone from "./phone-commands.js";
import { namesThread, optionalBoolean, optionalText, text, type Declarations } from "./command-declaration.js";
import { isString } from "./ipc.js";

/**
 * The iOS simulator panel. Each dock shows one device; a command carrying a `taskId` is a run driving
 * the device its own dock shows, and one carrying a `udid` names the device it acts on outright. The
 * user's own command from a phone names the thread the phone has open and says so in `byUser`, which no
 * run may.
 */
export type SimulatorCommand =
  /** Shows the panel and boots the device it names, by UDID or name, else the dock's own, else a default. */
  | { type: "simulator.open"; taskId?: string; device?: string; byUser?: boolean }
  /** Reads the devices this Mac has again. */
  | { type: "simulator.refresh" }
  /** Puts another device in the panel in front. */
  | { type: "simulator.select"; udid: string }
  | { type: "simulator.input"; taskId?: string; udid?: string; input: SimulatorInput; byUser?: boolean };

/**
 * A run's gestures go to the device its own dock shows, so it names itself and never a device outright.
 * The Mac's clipboard is the person's, so a run never moves text through it.
 */
function drivesSimulator(command: { taskId?: string; udid?: string; input: SimulatorInput; byUser?: boolean }): boolean {
  return command.byUser === undefined && isString(command.taskId) && command.udid === undefined && !usesMacClipboard(command.input);
}

const usesSimulator: phone.PhoneRule = (command) => phone.isString(command.taskId) && command.byUser === true
  && (command.device === undefined || phone.isString(command.device)) && (command.udid === undefined || phone.isString(command.udid));
/** The Mac's clipboard stays with whoever is in front of it. */
const touchesSimulator: phone.PhoneRule = (command) => usesSimulator(command) && phone.isRecord(command.input) && !usesMacClipboard(command.input as SimulatorInput);

export const simulatorCommands = {
  "simulator.open": { fields: { taskId: optionalText, device: optionalText, byUser: optionalBoolean }, at: "panel", agent: (command) => command.byUser === undefined && namesThread(command), phone: usesSimulator },
  "simulator.refresh": { fields: {}, at: "panel" },
  "simulator.select": { fields: { udid: text }, at: "panel" },
  "simulator.input": { fields: { taskId: optionalText, udid: optionalText, input: isSimulatorInput, byUser: optionalBoolean }, at: "panel", agent: drivesSimulator, phone: touchesSimulator },
} satisfies Declarations<SimulatorCommand>;
