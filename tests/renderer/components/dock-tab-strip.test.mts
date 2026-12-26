import { dom, mount, query } from "../../support/renderer-dom.mts";
import assert from "node:assert/strict";
import { test } from "vitest";
import React, { act } from "react";
import { LuBot as Bot, LuFileDiff as FileDiff, LuGitFork as GitFork } from "react-icons/lu";

import type { DockTab } from "../../../src/renderer/components/dock-registry.tsx";

const { DockTabStrip } = await import("../../../src/renderer/components/DockTabStrip.tsx");

const TABS: DockTab[] = [
  { id: "agents", title: "Subagents", icon: Bot, badge: 2, badgeLabel: "2 working", badgeTone: "working" },
  { id: "diff", title: "Changes", icon: FileDiff, badge: 3, badgeLabel: "3 files unreviewed" },
  { id: "side-1", title: "Side question", icon: GitFork, unread: true },
];

type StripProps = Parameters<typeof DockTabStrip>[0];

function strip(overrides: Partial<StripProps> = {}) {
  const workspace = { openMenu: null, actions: { setOpenMenu: () => {}, selectDockTab: async () => {}, setDockExpanded: async () => {}, setDockOpen: async () => {} } };
  return React.createElement(DockTabStrip, {
    workspace: workspace as unknown as StripProps["workspace"],
    tabs: TABS,
    launchers: [],
    activeTab: "diff",
    expanded: false,
    sidebarOpen: true,
    addMenuOpen: false,
    addMenu: React.createRef<HTMLDivElement>(),
    addMenuTrigger: React.createRef<HTMLButtonElement>(),
    onCloseTab: () => {},
    ...overrides,
  });
}

test("a tab waiting on the user is marked by more than its dot", async () => {
  const view = await mount(strip());
  const tab = query(view.container, '[data-dock-tab="side-1"]');
  assert.ok(tab.classList.contains("unread"));
  assert.ok(tab.querySelector('.right-dock-tab-attention[aria-label="Waiting for you"]'));
  assert.equal(query(view.container, '[data-dock-tab="diff"]').classList.contains("unread"), false);
  await view.unmount();
});

test("typing in the all-tabs menu jumps to the tab of that name", async () => {
  const workspace = { openMenu: "dock:tabs", actions: { setOpenMenu: () => {}, selectDockTab: async () => {}, setDockExpanded: async () => {}, setDockOpen: async () => {} } };
  const original = Object.getOwnPropertyDescriptor(dom.window.HTMLElement.prototype, "scrollWidth");
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return this.getAttribute("role") === "tablist" ? 1_000 : 0; } });
  const view = await mount(strip({ workspace: workspace as unknown as StripProps["workspace"] }));
  const menu = query<HTMLElement>(view.container, '[role="menu"][aria-label="Open tabs"]');
  assert.equal(dom.window.document.activeElement?.textContent, "Changes");
  await act(async () => { dom.window.document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true })); });
  assert.equal(dom.window.document.activeElement?.textContent, "Side question");
  await act(async () => { menu.querySelector("button")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); });
  assert.equal(dom.window.document.activeElement?.textContent, "Side question");
  await view.unmount();
  if (original) Object.defineProperty(dom.window.HTMLElement.prototype, "scrollWidth", original);
  else delete (dom.window.HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
});

test("a focused tab closes on Delete", async () => {
  const closed: string[] = [];
  const view = await mount(strip({ onCloseTab: (id) => closed.push(id) }));
  const tab = query<HTMLButtonElement>(view.container, '[data-dock-tab="side-1"] [role="tab"]');
  tab.focus();
  await act(async () => { tab.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
  assert.deepEqual(closed, ["side-1"]);
  assert.equal(query(view.container, '[data-dock-tab="side-1"] > button:not([role="tab"])').dataset.tip, "Close tab");
  await view.unmount();
});

test("a top bar key returns to the shell already open, and starts one only when there is none", async () => {
  const { dockKeys } = await import("../../../src/renderer/components/dock-registry.tsx");
  const calls: string[] = [];
  const launcher = { id: "terminal", title: "Terminal", description: "", command: "terminal", icon: () => null, open: () => { calls.push("new"); } };
  const press = (terminals: string[], dockTab: string) => dockKeys([launcher], {
    terminals: terminals.map((id) => ({ id })), browserTabs: [], dockTab,
    actions: { selectDockTab: (tab: string) => { calls.push(tab); }, setDockOpen: (open: boolean) => { calls.push(open ? "open" : "close"); } },
  } as unknown as Parameters<typeof dockKeys>[1])[0]!.open();
  press([], "diff");
  press(["first", "second"], "diff");
  press(["first", "second"], "first");
  assert.deepEqual(calls, ["new", "second", "open", "first", "open"]);
});
