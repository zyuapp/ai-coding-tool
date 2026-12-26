import { WINDOW_ACTIVITY_EVENT, windowInUse } from "./window-activity";

const STEPS = 6;
/** One turn a second, stepping on the wall clock's second so a turn shares a frame with the counts. */
const STEP_MS = 1_000 / STEPS;

const marks = new Set<HTMLElement>();
let timer: ReturnType<typeof setTimeout> | undefined;

function turn() {
  const now = Date.now();
  const step = String(Math.floor(now / STEP_MS) % STEPS);
  for (const mark of marks) mark.style.setProperty("--step", step);
  timer = setTimeout(turn, STEP_MS - (now % STEP_MS));
}

function follow() {
  clearTimeout(timer);
  timer = undefined;
  if (marks.size && windowInUse()) turn();
}

/**
 * Turns a mark for as long as it is mounted, in step with every other. All of them move in one
 * frame, and rest while another app is in front. An endless CSS animation, stepped or not, makes
 * Chromium draw the whole window on every display refresh.
 */
export function turnMark(mark: HTMLElement) {
  if (!marks.size) window.addEventListener(WINDOW_ACTIVITY_EVENT, follow);
  marks.add(mark);
  follow();
  return () => {
    marks.delete(mark);
    if (marks.size) return;
    window.removeEventListener(WINDOW_ACTIVITY_EVENT, follow);
    follow();
  };
}
