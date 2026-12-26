import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import React, { act } from "react";
import { mount, query } from "../support/renderer-dom.mts";

const { WorkingMark } = await import("../../src/renderer/components/WorkingMark.tsx");
const { installCaretRest } = await import("../../src/renderer/caret-rest.ts");

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setShown(shown: boolean) {
  return act(async () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: shown ? "visible" : "hidden" });
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
}

test("working marks turn in step, and rest while the window is out of sight", async () => {
  const view = await mount(React.createElement(WorkingMark));
  await pass(500);
  const later = await mount(React.createElement(WorkingMark));
  const step = (mounted = view) => query<HTMLElement>(mounted.container, ".task-spinner").style.getPropertyValue("--step");
  assert.equal(step(later), step(), "a mark that mounts later joins the others");
  const start = step();
  await pass(200);
  assert.notEqual(step(), start);
  assert.equal(step(later), step());

  await setShown(false);
  const rested = step();
  await pass(200);
  assert.equal(step(), rested);

  await setShown(true);
  await pass(200);
  assert.notEqual(step(), rested, "coming back sets it turning again");
  await later.unmount();
  await view.unmount();
  assert.equal(vi.getTimerCount(), 0, "nothing keeps ticking once no mark is left");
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
