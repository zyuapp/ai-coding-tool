import { Notification, powerMonitor, type BrowserWindow } from "electron";
import type { ThreadNotice } from "../contracts/ipc.js";

/** Says what happened where the user already is, since taking the window would take their place. */
export function notify(title: string, body: string, onClick?: () => void) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body, silent: true });
  if (onClick) notification.on("click", onClick);
  notification.show();
}

/** What a notice needs from main: the window it belongs to, and bringing that window back to the user. */
export type NoticeHost = {
  window: () => BrowserWindow | null;
  reveal: () => void;
};

/**
 * Takes a thread's notice to where the user is. A window they are already looking at says it itself,
 * so nothing is announced then; anywhere else the desktop carries it and the click lands on the thread.
 */
export function announceThread(host: NoticeHost, notice: ThreadNotice) {
  const window = host.window();
  if (!window || window.isDestroyed() || window.isFocused()) return;
  notify(notice.title, notice.headline, () => {
    host.reveal();
    const shown = host.window();
    if (shown && !shown.isDestroyed()) shown.webContents.send("window:open-thread", notice.taskId);
  });
}

/** How long this computer sits untouched before the user counts as away from it. */
const AWAY_AFTER_SECONDS = 180;

/** Whether someone is at this computer to read what Home says. A desktop that cannot tell counts as attended, or Home would never speak there. */
export function desktopAttended(): boolean {
  const state = powerMonitor.getSystemIdleState(AWAY_AFTER_SECONDS);
  return state !== "idle" && state !== "locked";
}

/** Whether the user has stepped away from this computer: it is locked, or nobody has touched it for a while. */
export function desktopAway(): boolean {
  return powerMonitor.getSystemIdleState(AWAY_AFTER_SECONDS) !== "active";
}
