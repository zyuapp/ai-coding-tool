/** How long the caret blinks after the last key or click. */
const REST_AFTER_MS = 10_000;
const WAKING = ["keydown", "input", "pointerdown", "focusin", "focus"] as const;

/**
 * Holds the caret lit once typing pauses, since each blink makes Chromium draw the window. The next
 * key, click or focus sets it blinking again.
 */
export function installCaretRest() {
  const root = document.documentElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    clearTimeout(timer);
    root.removeAttribute("data-caret-resting");
    timer = setTimeout(() => root.setAttribute("data-caret-resting", ""), REST_AFTER_MS);
  };
  wake();
  for (const type of WAKING) window.addEventListener(type, wake, true);
  return () => {
    clearTimeout(timer);
    for (const type of WAKING) window.removeEventListener(type, wake, true);
    root.removeAttribute("data-caret-resting");
  };
}
