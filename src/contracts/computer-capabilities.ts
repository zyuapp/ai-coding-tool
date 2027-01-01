import type { AppCommand } from "./commands.js";
import { computerQueryDefinitions, type ComputerQuery } from "./computers.js";
import { workspaceCommandDefinitions } from "./workspace-view-input.js";

/** Capability names are open strings on the wire: a peer may know names this build has never seen.
 * Undefined identifies hosts from before capability discovery, which keep best-effort behavior. */
export type ComputerCapabilities = readonly string[] | undefined;

/** That this host takes word of whether the user is at the other computer. An older one hangs up on it. */
const PRESENCE = "presence";

/** That focus never holds up the command behind it here, so commands land in the order they were sent and can be foretold. */
const PROMPT_FOCUS = "prompt-focus";

export const COMPUTER_CAPABILITIES: readonly string[] = [
  PRESENCE,
  PROMPT_FOCUS,
  ...workspaceCommandDefinitions().flatMap(({ type, fields }) => [
    `command:${type}`, ...fields.map((field) => `command:${type}:${field}`),
  ]),
  ...computerQueryDefinitions().flatMap(({ kind, fields }) => [
    `query:${kind}`, ...fields.map((field) => `query:${kind}:${field}`),
  ]),
];

export const REMOTE_UNSUPPORTED = "This feature is unavailable on that computer. Updating AI Coding Tool there may help.";

const indexes = new WeakMap<readonly string[], ReadonlySet<string>>();

function supports(capabilities: ComputerCapabilities, names: readonly string[]): boolean {
  if (capabilities === undefined) return true;
  let index = indexes.get(capabilities);
  if (!index) { index = new Set(capabilities); indexes.set(capabilities, index); }
  return names.every((name) => index.has(name));
}

function requirements(prefix: string, value: object, discriminator: string): string[] {
  return [prefix, ...Object.entries(value).filter(([key, value]) => key !== discriminator && value !== undefined).map(([key]) => `${prefix}:${key}`)];
}

/** Unlike a command, this is never tried on a host that has not said it takes it. */
export function supportsPresence(capabilities: ComputerCapabilities): boolean {
  return capabilities !== undefined && supports(capabilities, [PRESENCE]);
}

/** An older host can finish two quick clicks out of order, so what they do there is waited for. */
export function landsInOrder(capabilities: ComputerCapabilities): boolean {
  return capabilities !== undefined && supports(capabilities, [PROMPT_FOCUS]);
}

/** Whether a host takes images ahead of their message, and the message under an id it was given. Never tried on one that has not said so. */
export function takesImagesAhead(capabilities: ComputerCapabilities): boolean {
  return capabilities !== undefined && supports(capabilities, ["query:attachment-part", "command:attachments.send:messageId"]);
}

/** Shared by routing, controls and the socket. A new option cannot silently disappear on an old host. */
export function supportsComputerCommand(capabilities: ComputerCapabilities, command: AppCommand): boolean {
  return supports(capabilities, requirements(`command:${command.type}`, command, "type"));
}

export function supportsComputerQuery(capabilities: ComputerCapabilities, query: ComputerQuery): boolean {
  return supports(capabilities, requirements(`query:${query.kind}`, query, "kind"));
}
