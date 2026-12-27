import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, vi } from "vitest";
import { watchPresence } from "../../src/main/presence.js";

test("the user counts as gone the moment the screen locks or the computer sleeps, and is found again once back", (t) => {
  vi.useFakeTimers();
  t.onTestFinished(() => { vi.useRealTimers(); });
  const monitor = new EventEmitter();
  let here = true;
  let told: boolean | undefined;
  watchPresence(monitor, () => here, (present) => { told = present; });
  assert.equal(told, true);

  here = false;
  vi.advanceTimersByTime(10_000);
  assert.equal(told, false, "nobody has touched it for a while");
  here = true;
  vi.advanceTimersByTime(10_000);
  assert.equal(told, true);

  for (const [leave, back] of [["lock-screen", "unlock-screen"], ["suspend", "resume"]] as const) {
    monitor.emit(leave);
    assert.equal(told, false, leave);
    vi.advanceTimersByTime(10_000);
    assert.equal(told, false, `the keys were touched just before the ${leave}`);
    monitor.emit(back);
    assert.equal(told, true, back);
  }
});
