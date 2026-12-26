import { useSyncExternalStore } from "react";
import { WINDOW_ACTIVITY_EVENT, windowInUse } from "./window-activity";

/**
 * One timer for every count that moves once a second, aligned to the wall clock's second, so they
 * redraw together in one frame rather than each on its own. It runs only while something counts.
 */
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setTimeout> | undefined;

function tick() {
  now = Date.now();
  timer = setTimeout(tick, 1_000 - (now % 1_000));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!listeners.size) {
    now = Date.now();
    timer = setTimeout(tick, 1_000 - (now % 1_000));
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearTimeout(timer);
    timer = undefined;
  };
}

const still = () => () => undefined;
const current = () => now;

const second = (at: number) => Math.floor(at / 1_000);
const loadedAt = second(now);

function subscribeInUse(listener: () => void) {
  let stop = windowInUse() ? subscribe(listener) : undefined;
  const follow = () => {
    stop?.();
    stop = windowInUse() ? subscribe(listener) : undefined;
  };
  window.addEventListener(WINDOW_ACTIVITY_EVENT, follow);
  return () => {
    window.removeEventListener(WINDOW_ACTIVITY_EVENT, follow);
    stop?.();
  };
}

/**
 * Seconds counted since the page loaded, for a mark that moves while work runs. It rests while
 * another app is in front. An endless CSS animation, stepped or not, makes Chromium draw the whole
 * window on every display refresh; a beat costs the one frame the counts already redraw in.
 */
export function useBeat() {
  return useSyncExternalStore(subscribeInUse, () => second(now) - loadedAt);
}

/** The time, moving once a second while `live`; otherwise read once, when the caller renders. */
export function useSecondClock(live: boolean) {
  const clock = useSyncExternalStore(live ? subscribe : still, current);
  return live ? clock : Date.now();
}
