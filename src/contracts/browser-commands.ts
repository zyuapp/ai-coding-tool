import { isBrowserGesture, type BrowserAction, type BrowserGesture } from "../domain/browser.js";
import { isImportSite, isImportSourceId } from "../domain/browser-import.js";
import { agentId, boolean, nullable, optionalBoolean, optionalText, step, text, type Declarations } from "./command-declaration.js";
import { isBrowserAction, isString, MAX_URL_LENGTH } from "./ipc.js";
import * as phone from "./phone-commands.js";

/**
 * The browser panel, which holds one session for the whole app rather than one per project or thread.
 * A command carrying a `taskId` is a run asking; the user's own commands carry none, and visiting a
 * site is the consent that lets a run reach that origin afterwards. The user's own command from a phone
 * names the thread the phone has open and says so in `byUser`, which no run may.
 */
export type BrowserCommand =
  | { type: "browser.open"; taskId?: string; url: string; tabId?: string; newTab?: boolean; byUser?: boolean }
  /** An empty tab, waiting for an address. Only the user opens one; a run always names a page. */
  | { type: "browser.new-tab" }
  | { type: "browser.close-tab"; taskId?: string; tabId: string }
  | { type: "browser.select-tab"; taskId?: string; tabId: string }
  | { type: "browser.go"; taskId?: string; tabId?: string; delta: -1 | 1; byUser?: boolean }
  | { type: "browser.reload"; taskId?: string; tabId?: string; byUser?: boolean }
  | { type: "browser.act"; taskId?: string; tabId?: string; action: BrowserAction }
  /** The user's own touch on a page they see from another screen. */
  | { type: "browser.gesture"; taskId: string; tabId: string; gesture: BrowserGesture }
  /** Answers the navigation a run is waiting on. Allowing it also allows that origin from now on. */
  | { type: "browser.decide"; taskId?: string; allow: boolean; approvalId: string }
  /** Takes back one allowed site, so a run asks before it opens it again. */
  | { type: "browser.forget-origin"; origin: string }
  /** Signs the whole app out: cookies, storage, and caches for every site. */
  | { type: "browser.clear-data" };

/**
 * Copies another browser's cookies for the sites the user picks into the browser panel. Only the
 * user imports, so none of these appear in `ExternalCommand`.
 */
export type BrowserImportCommand =
  /** Looks for the browser profiles on this machine. */
  | { type: "browser-import.read" }
  /** Opens one profile's sites to pick from, or closes the list with null. */
  | { type: "browser-import.choose"; sourceId: string | null }
  | { type: "browser-import.toggle"; site: string }
  | { type: "browser-import.filter"; text: string }
  | { type: "browser-import.run" }
  /** Repeats the last import, reading fresh cookies for the same sites. */
  | { type: "browser-import.again" };

/** A run drives the browser as itself, so every browser command names the thread that asked. */
function drivesBrowser(command: { taskId?: string; tabId?: string; url?: string; byUser?: boolean }): boolean {
  return command.byUser === undefined && isString(command.taskId) && agentId(command.tabId) && (command.url === undefined || isString(command.url, MAX_URL_LENGTH));
}

/** A phone answers for the thread that asked, whatever the window has open. */
const decidesSite: phone.PhoneRule = (command) => phone.isString(command.taskId) && phone.isString(command.approvalId) && typeof command.allow === "boolean";

const usesBrowser: phone.PhoneRule = (command) => phone.isString(command.taskId) && command.byUser === true
  && (command.tabId === undefined || phone.isString(command.tabId)) && (command.url === undefined || phone.isString(command.url, MAX_URL_LENGTH));
const touchesPage: phone.PhoneRule = (command) => phone.isString(command.taskId) && phone.isString(command.tabId);

export const browserCommands = {
  "browser.open": { fields: { taskId: optionalText, url: text, tabId: optionalText, newTab: optionalBoolean, byUser: optionalBoolean }, at: "panel", agent: drivesBrowser, phone: usesBrowser },
  "browser.new-tab": { fields: {}, at: "panel" },
  "browser.close-tab": { fields: { taskId: optionalText, tabId: text }, at: "panel", agent: drivesBrowser, phone: touchesPage },
  "browser.select-tab": { fields: { taskId: optionalText, tabId: text }, at: "panel", agent: drivesBrowser },
  "browser.go": { fields: { taskId: optionalText, tabId: optionalText, delta: step, byUser: optionalBoolean }, at: "panel", agent: drivesBrowser, phone: usesBrowser },
  "browser.reload": { fields: { taskId: optionalText, tabId: optionalText, byUser: optionalBoolean }, at: "panel", agent: drivesBrowser, phone: usesBrowser },
  "browser.act": { fields: { taskId: optionalText, tabId: optionalText, action: isBrowserAction }, at: "panel", agent: drivesBrowser },
  "browser.gesture": { fields: { taskId: text, tabId: text, gesture: isBrowserGesture }, at: "panel", phone: touchesPage },
  "browser.decide": { fields: { taskId: optionalText, allow: boolean, approvalId: text }, at: "panel", phone: decidesSite },
  "browser.forget-origin": { fields: { origin: text }, at: "local", phone: (command) => phone.isString(command.origin, MAX_URL_LENGTH) },
  "browser.clear-data": { fields: {}, at: "local", phone: phone.always },
} satisfies Declarations<BrowserCommand>;

export const browserImportCommands = {
  "browser-import.read": { fields: {}, at: "local" },
  "browser-import.choose": { fields: { sourceId: nullable(isImportSourceId) }, at: "local" },
  "browser-import.toggle": { fields: { site: isImportSite }, at: "local" },
  "browser-import.filter": { fields: { text: (value): value is string => typeof value === "string" && value.length <= 256 }, at: "local" },
  "browser-import.run": { fields: {}, at: "local" },
  "browser-import.again": { fields: {}, at: "local" },
} satisfies Declarations<BrowserImportCommand>;
