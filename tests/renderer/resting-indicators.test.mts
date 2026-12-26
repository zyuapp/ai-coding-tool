import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import React, { act } from "react";
import { mount, query } from "../support/renderer-dom.mts";

const { WorkingMark } = await import("../../src/renderer/components/WorkingMark.tsx");
const { installCaretRest } = await import("../../src/renderer/caret-rest.ts");
const { WINDOW_ACTIVITY_EVENT } = await import("../../src/renderer/window-activity.ts");

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setActive(active: boolean) {
  return act(async () => {
    document.documentElement.toggleAttribute("data-window-inactive", !active);
    window.dispatchEvent(new window.Event(WINDOW_ACTIVITY_EVENT));
  });
}

test("a working mark turns once a second, and rests while another app is in front", async () => {
  const view = await mount(React.createElement(WorkingMark));
  const notch = () => Number(query<HTMLElement>(view.container, ".task-spinner").style.getPropertyValue("--notch"));
  const start = notch();
  await pass(3_000);
  assert.equal(notch(), start + 3);

  await setActive(false);
  const rested = notch();
  await pass(5_000);
  assert.equal(notch(), rested);

  await setActive(true);
  await pass(1_000);
  assert.ok(notch() > rested, "coming back sets it turning again");
  await view.unmount();
});

test("the caret rests once typing pauses, and the next key wakes it", () => {
  const stop = installCaretRest();
  const resting = () => document.documentElement.hasAttribute("data-caret-resting");
  vi.advanceTimersByTime(9_000);
  window.dispatchEvent(new window.Event("keydown"));
  vi.advanceTimersByTime(9_000);
  assert.equal(resting(), false, "a key starts the wait again");
  vi.advanceTimersByTime(1_000);
  assert.equal(resting(), true);
  window.dispatchEvent(new window.Event("keydown"));
  assert.equal(resting(), false);
  stop();
});
