import assert from "node:assert/strict";
import { test, vi } from "vitest";
import React, { act } from "react";
import { dom, mount, query } from "../support/renderer-dom.mts";
import { seedProjectTasks } from "../support/sidebar.mts";
import { fakeDesktop } from "../support/desktop-api.mts";
import { App } from "../../src/renderer/App.tsx";

vi.mock("../../src/renderer/task-workspace/workspace-connection.ts", () => import("../support/in-process-workspace.mts"));

function menuItem(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => (button.querySelector(".menu-label") ?? button).textContent === label);
}

test("a row's menu pins its thread above Priority, and unpinning puts it back", async () => {
  seedProjectTasks([
    { id: "quiet", title: "Quiet", updatedAt: 1 },
    { id: "waiting", title: "Review me", updatedAt: 2, outcome: "finished" },
  ]);
  window.desktop = fakeDesktop();
  const view = await mount(React.createElement(App));
  const sections = () => [...view.container.querySelectorAll(".activity-group nav")].map((nav) => [nav.getAttribute("aria-label"), [...nav.querySelectorAll("[data-tip-overflow]")].map((title) => title.textContent)]);
  const choose = async (section: string, label: string) => {
    await act(async () => { query<HTMLElement>(view.container, `nav[aria-label="${section}"] .task-row`).dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true })); });
    await act(async () => { menuItem(label)!.click(); });
  };
  try {
    const before = sections();
    await choose("Threads", "Pin");
    assert.deepEqual(sections(), [["Pinned", ["Quiet"]], ["Priority", ["Review me"]], ["Threads", []]]);
    await choose("Pinned", "Unpin");
    assert.deepEqual(sections(), before, "an empty Pinned is not drawn");
  } finally { await view.unmount(); }
});
