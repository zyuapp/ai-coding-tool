/** What a phone draws of the open thread's dock: its shells, its pages, its simulator and the side chats beside it. */
import type { MobileBeside, MobileDock, MobileSimulator } from "../contracts/mobile-panels.js";
import type { BrowserTab } from "../domain/browser.js";
import type { TerminalSession } from "../domain/terminal.js";
import type { Thread } from "../domain/thread.js";
import { dockFor } from "./workspace-dock.js";
import type { WorkspaceState } from "./workspace-state.js";

/** The dock of a thread `holder` holds, whose pages, device and side chats only this computer's own threads show. */
export function projectDock(holder: WorkspaceState, thread: Thread, elsewhere: boolean): MobileDock {
  const dock = dockFor(holder, thread.id);
  return {
    terminals: dock.terminals.map(projectTerminal),
    pages: elsewhere ? null : dock.browserTabs.map(projectPage),
    chats: elsewhere ? null : holder.sideChats.filter((chat) => chat.sourceThreadId === thread.id).map(({ id }) => ({ id, title: titleOf(holder, id), running: holder.activeRuns[id] !== undefined })),
    simulator: elsewhere || !dock.simulatorId ? null : projectSimulator(holder, dock.simulatorId),
  };
}

/** The thread a side chat was forked beside, or null for a thread of its own. */
export function projectBeside(state: WorkspaceState, thread: Thread): MobileBeside | null {
  const source = state.sideChats.find((chat) => chat.id === thread.id)?.sourceThreadId;
  return source === undefined ? null : { id: source, title: titleOf(state, source) };
}

function titleOf(state: WorkspaceState, id: string): string {
  return state.threads.find((thread) => thread.id === id)?.title || "Untitled thread";
}

function projectTerminal({ id, title, status, exitCode, error }: TerminalSession) {
  return { id, title, running: status === "running", ...(exitCode === undefined ? {} : { exitCode }), ...(error === undefined ? {} : { error }) };
}

function projectPage({ id, url, title, loading, canGoBack, canGoForward, error }: BrowserTab) {
  return { id, url, title, loading, canGoBack, canGoForward, ...(error === undefined ? {} : { error }) };
}

function projectSimulator({ simulator }: WorkspaceState, udid: string): MobileSimulator | null {
  const device = simulator.devices.find((item) => item.udid === udid);
  if (!device) return null;
  const error = simulator.errors[udid];
  return { udid, name: device.name, ready: device.state === "booted", orientation: simulator.orientations[udid] ?? "portrait", ...(error === undefined ? {} : { error }) };
}
