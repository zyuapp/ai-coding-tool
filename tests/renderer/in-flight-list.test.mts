import { fakeDesktop } from "../support/desktop-api.mts";
import assert from "node:assert/strict";
import { test } from "vitest";
import React, { act } from "react";
import type { InFlightThread } from "../../src/application/in-flight.ts";
import type { CoordinationView } from "../../src/application/coordination-view.ts";
import type { RowsInView } from "../../src/renderer/rows-in-view.ts";
import { mount, query } from "../support/renderer-dom.mts";

const { InFlightList } = await import("../../src/renderer/components/InFlightList.tsx");

const thread = (id: string, overrides: Partial<InFlightThread> = {}): InFlightThread => ({ id, title: id, status: "working", project: null, computer: null, ...overrides });
const NOTHING_ASKED = { approvals: [], decisions: [] };

/** Home's own rows on screen, moved as scrolling would. */
function scroller() {
  let shown: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const inView: RowsInView = { watch: () => () => {}, subscribe: (heard) => { listeners.add(heard); return () => listeners.delete(heard); }, read: () => shown };
  return { inView, show: (...ids: string[]) => act(async () => { shown = new Set(ids); for (const heard of listeners) heard(); }) };
}

async function list(threads: InFlightThread[], { answered = NOTHING_ASKED, inView = scroller().inView }: { answered?: Pick<CoordinationView, "approvals" | "decisions">; inView?: RowsInView } = {}) {
  window.desktop = fakeDesktop();
  const selected: string[] = [];
  let menu: string | null = null;
  const element = () => React.createElement(InFlightList, { threads, answered, inView, openMenu: menu, onSetOpenMenu: (next: string | null) => { menu = next; }, onSelect: (id: string) => { selected.push(id); } });
  const view = await mount(element());
  const rows = () => [...view.container.querySelectorAll<HTMLElement>("[data-thread-id]")].map((row) => row.dataset.threadId);
  const press = async (selector: string) => {
    await act(async () => { query<HTMLButtonElement>(view.container, selector).click(); });
    await view.render(element());
  };
  return { container: view.container, rows, press, selected };
}

test("a thread is left out while the page shows it, and listed once it is scrolled away", async () => {
  const { inView, show } = scroller();
  const asking = { thread: { id: "asks" }, decision: {} } as unknown as CoordinationView["decisions"][number];
  const { container, rows } = await list([thread("asks", { status: "asking" }), thread("homes")], { inView, answered: { approvals: [], decisions: [asking] } });
  assert.deepEqual(rows(), ["homes"], "what the Needs-you card asks is not asked twice");
  await show("homes");
  assert.equal(container.querySelector(".in-flight-list"), null, "with nothing to list, nothing is drawn");
  await show();
  assert.deepEqual(rows(), ["homes"]);
});

test("many threads stay on one line until the rest are asked for, and a row opens its thread", async () => {
  const { rows, press, selected } = await list(["a", "b", "c", "d", "e"].map((id) => thread(id)));
  assert.deepEqual(rows(), ["a", "b", "c"]);
  await press('[aria-label="Show all 5 threads"]');
  assert.deepEqual(rows(), ["a", "b", "c", "d", "e"]);
  await press('[data-thread-id="e"] button');
  assert.deepEqual(selected, ["e"]);
  assert.deepEqual(rows(), ["a", "b", "c"], "opening a thread folds the list");
});
