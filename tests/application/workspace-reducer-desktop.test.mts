import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce, WORKSPACE_ERRORS } from "../../src/application/workspace-reducer.ts";
import { dock, task, workspace } from "./workspace-reducer-fixtures.mts";
import { EMPTY_DOCK } from "../../src/application/workspace-dock.ts";
import type { InstalledApp } from "../../src/contracts/ipc.ts";

test("closing the visible window releases terminal records while browser URLs reopen on mount", () => {
  const state = workspace({ currentId: "task-1", threads: [task("task-1")], docks: {
    "task-1": { ...EMPTY_DOCK, open: true, tab: "page", browserTabId: "page", browserTabs: [{ id: "page", url: "https://example.com/", title: "Page", loading: true, canGoBack: true, canGoForward: true, error: "stale" }], terminals: [{ id: "shell", cwd: "/repo", title: "Shell", taskId: "task-1", status: "running" }], terminalId: "shell" },
    draft: { ...EMPTY_DOCK, open: true, tab: "draft-shell", terminals: [{ id: "draft-shell", cwd: "/repo", title: "Shell", taskId: null, status: "running" }], terminalId: "draft-shell" },
  } });
  const closed = reduce(state, { type: "view.closed" });
  assert.equal(closed.state.focused, false);
  assert.deepEqual(closed.state.docks["task-1"].terminals, []);
  assert.equal(closed.state.docks.draft.tab, "home");
  assert.equal(closed.state.docks.draft.terminalId, null);
  assert.deepEqual(dock(closed.state).browserTabs, [{ id: "page", url: "https://example.com/", title: "Page", loading: false, canGoBack: false, canGoForward: false }]);
  assert.deepEqual(closed.effects, []);
  const mounted = reduce(closed.state, { type: "view.mounted" });
  assert.ok(mounted.effects.some((effect) => effect.type === "browser.open" && effect.tabId === "page"));
  assert.ok(mounted.effects.some((effect) => effect.type === "browser.show" && effect.tabId === "page"));
});

test("a terminal opens in the thread's own checkout and takes a dock tab of its own", () => {
  const state = {
    ...workspace(),
    projects: [{ id: "project-1", root: "/repo" }],
    threads: [task("task-1", { projectId: "project-1" })],
    currentId: "task-1",
  };

  const opened = reduce(state, { type: "terminal.open" });
  const [terminal] = dock(opened.state).terminals;

  assert.equal(terminal.cwd, "/repo");
  assert.equal(terminal.title, "repo");
  assert.equal(terminal.taskId, "task-1");
  assert.equal(terminal.status, "running");
  assert.equal(dock(opened.state).terminalId, terminal.id);
  assert.equal(dock(opened.state).open, true, "a shell has to land somewhere the user can see it");
  assert.equal(dock(opened.state).tab, terminal.id, "a shell is a tab in the dock, not a tab inside a panel");
  assert.deepEqual(opened.effects, [{ type: "terminal.start", terminalId: terminal.id, cwd: "/repo" }, { type: "focus-window" }], "the shell starts, and the window hands it the keyboard");

  const inWorktree = { ...state, threads: [task("task-1", { projectId: "project-1", worktreeId: "w1" })], worktrees: [{ id: "w1", projectId: "project-1", root: "/worktrees/repo-w1", workspaceId: "ws-1", baseCommit: "abc", createdAt: 1, lastUsedAt: 1 }] };
  assert.equal(dock(reduce(inWorktree, { type: "terminal.open" }).state).terminals[0].cwd, "/worktrees/repo-w1");
});

test("a file named in a message opens against the checkout that thread works in", () => {
  const state = { ...workspace(), projects: [{ id: "project-1", root: "/repo" }], threads: [task("task-1", { projectId: "project-1" })], currentId: "task-1" };
  assert.deepEqual(reduce(state, { type: "file.open", path: "src/App.tsx", line: 42 }).effects, [{ type: "file.open", roots: ["/repo"], path: "src/App.tsx", line: 42 }]);

  const checkout = (id: string, lastUsedAt: number) => ({ id, projectId: "project-1", root: `/worktrees/repo-${id}`, workspaceId: `ws-${id}`, baseCommit: id, createdAt: 1, lastUsedAt });
  const inWorktree = { ...state, threads: [task("task-1", { projectId: "project-1", worktreeId: "w1" })], worktrees: [checkout("w1", 1), checkout("w2", 9)] };
  /** Nearest the thread first: its own checkout, then its project, then the project's other checkouts. */
  assert.deepEqual(reduce(inWorktree, { type: "file.open", path: "src/App.tsx" }).effects, [{ type: "file.open", roots: ["/worktrees/repo-w1", "/repo", "/worktrees/repo-w2"], path: "src/App.tsx", line: null }]);
  const refused = reduce(workspace(), { type: "file.open", path: "src/App.tsx" });
  assert.deepEqual(refused.effects, []);
  assert.equal(refused.state.actionError, WORKSPACE_ERRORS.fileFolder);
  const named = reduce(workspace(), { type: "file.open", path: "/etc/hosts" });
  assert.deepEqual(named.effects, [{ type: "file.open", roots: [], path: "/etc/hosts", line: null }], "a file named in full opens without a checkout to look in");
});

test("opening the thread in another application hands over the checkout it works in", () => {
  const state = {
    ...workspace(),
    projects: [{ id: "project-1", root: "/repo" }],
    threads: [task("task-1", { projectId: "project-1" })],
    currentId: "task-1",
    openMenu: "workspace:open-in",
  };

  const local = reduce(state, { type: "app.open-folder", appId: "cursor" });
  assert.deepEqual(local.effects, [{ type: "app.open-folder", root: "/repo", appId: "cursor" }]);
  assert.equal(local.state.openMenu, null, "choosing an application closes the list");

  const inWorktree = { ...state, threads: [task("task-1", { projectId: "project-1", worktreeId: "w1" })], worktrees: [{ id: "w1", projectId: "project-1", root: "/worktrees/repo-w1", workspaceId: "ws-1", baseCommit: "abc", createdAt: 1, lastUsedAt: 1 }] };
  assert.deepEqual(
    reduce(inWorktree, { type: "app.open-folder", appId: "terminal" }).effects,
    [{ type: "app.open-folder", root: "/worktrees/repo-w1", appId: "terminal" }],
    "a thread in a worktree hands over the worktree",
  );

  const refused = reduce(workspace(), { type: "app.open-folder", appId: "cursor" });
  assert.deepEqual(refused.effects, []);
  assert.equal(refused.state.actionError, WORKSPACE_ERRORS.appFolder);
});

test("picking a shell brings it to the front of its dock and gives it the keyboard", () => {
  const state = workspace({ currentId: "task-1", threads: [task("task-1")], docks: {
    "task-1": { ...EMPTY_DOCK, open: false, tab: "agents", terminals: [
      { id: "first", cwd: "/repo", title: "Shell", taskId: "task-1", status: "running" },
      { id: "second", cwd: "/repo", title: "Shell", taskId: "task-1", status: "running" },
    ], terminalId: "first" },
  } });
  const picked = reduce(state, { type: "terminal.select", terminalId: "second" });
  assert.partialDeepStrictEqual(dock(picked.state), { open: true, tab: "second", terminalId: "second" });
  assert.equal(picked.state.dockFocus?.tab, "second");
  assert.deepEqual(reduce(state, { type: "terminal.select", terminalId: "gone" }).state, state);
});

test("a terminal needs a folder to start in", () => {
  const refused = reduce(workspace(), { type: "terminal.open" });

  assert.deepEqual(dock(refused.state).terminals, []);
  assert.deepEqual(refused.effects, []);
  assert.equal(refused.state.actionError, WORKSPACE_ERRORS.terminalFolder);
});

test("application help actions ask the desktop without changing workspace state", () => {
  const state = workspace();
  const updates = reduce(state, { type: "app.check-for-updates" });
  const licenses = reduce(state, { type: "app.open-source-licenses" });

  assert.equal(updates.state, state);
  assert.deepEqual(updates.effects, [{ type: "app.check-for-updates" }]);
  assert.equal(licenses.state, state);
  assert.deepEqual(licenses.effects, [{ type: "app.open-source-licenses" }]);
});

test("the update main reports is the only thing that writes it, and each step asks only from the stage it belongs to", () => {
  const idle = workspace();
  assert.deepEqual(reduce(idle, { type: "app.download-update" }).effects, []);

  const available = reduce(idle, { type: "app.update-changed", update: { status: "available", version: "1.0.0" } }).state;
  assert.deepEqual(available.appUpdate, { status: "available", version: "1.0.0" });
  const download = reduce(available, { type: "app.download-update" });
  assert.equal(download.state, available);
  assert.deepEqual(download.effects, [{ type: "app.download-update" }]);
  assert.deepEqual(reduce(available, { type: "app.install-update" }).effects, []);

  const ready = reduce(available, { type: "app.update-changed", update: { status: "ready", version: "1.0.0" } }).state;
  assert.deepEqual(reduce(ready, { type: "app.download-update" }).effects, []);
  assert.deepEqual(reduce(ready, { type: "app.install-update" }).effects, [{ type: "app.install-update" }]);
});

test("what a shell reports is the only thing that writes the terminal record, and its output is never state", () => {
  const opened = reduce(workspace({ lastFolder: "/repo" }), { type: "terminal.open" });
  const [terminal] = dock(opened.state).terminals;

  const named = reduce(opened.state, { type: "terminal.updated", update: { terminalId: terminal.id, title: "npm run dev" } });
  assert.equal(dock(named.state).terminals[0].title, "npm run dev");

  const exited = reduce(named.state, { type: "terminal.updated", update: { terminalId: terminal.id, status: "exited", exitCode: 1 } });
  assert.equal(dock(exited.state).terminals[0].status, "exited");
  assert.equal(dock(exited.state).terminals[0].exitCode, 1);
  assert.deepEqual(exited.effects, [], "a record change asks for no work");

  const stray = reduce(exited.state, { type: "terminal.updated", update: { terminalId: "gone", title: "Nowhere" } });
  assert.equal(stray.state, exited.state);

  assert.equal(JSON.stringify(exited.state).includes("output"), false);
});

test("typing and resizing a terminal ask for work without touching state", () => {
  const opened = reduce(workspace({ lastFolder: "/repo" }), { type: "terminal.open" });
  const [terminal] = dock(opened.state).terminals;

  const typed = reduce(opened.state, { type: "terminal.input", terminalId: terminal.id, data: "ls\r" });
  assert.equal(typed.state, opened.state);
  assert.deepEqual(typed.effects, [{ type: "terminal.write", terminalId: terminal.id, data: "ls\r" }]);

  const resized = reduce(opened.state, { type: "terminal.resize", terminalId: terminal.id, cols: 120, rows: 40 });
  assert.equal(resized.state, opened.state);
  assert.deepEqual(resized.effects, [{ type: "terminal.resize", terminalId: terminal.id, cols: 120, rows: 40 }]);
});

test("closing a terminal hands the panel its neighbour and kills only the shell that went", () => {
  const first = reduce(workspace({ lastFolder: "/repo" }), { type: "terminal.open" });
  const second = reduce(first.state, { type: "terminal.open" });
  const [one, two] = dock(second.state).terminals;

  const closed = reduce(second.state, { type: "terminal.close", terminalId: two.id });
  assert.deepEqual(dock(closed.state).terminals.map((terminal) => terminal.id), [one.id]);
  assert.equal(dock(closed.state).terminalId, one.id);
  assert.deepEqual(closed.effects, [{ type: "terminal.close", terminalId: two.id }]);

  const empty = reduce(closed.state, { type: "terminal.close", terminalId: one.id });
  assert.equal(dock(empty.state).terminalId, null);
  assert.deepEqual(dock(empty.state).terminals, []);
});

test("restarting a shell starts a new one in its folder, in its tab, and kills the old one", () => {
  const first = reduce(workspace({ lastFolder: "/repo" }), { type: "terminal.open" });
  const second = reduce(first.state, { type: "terminal.open", cwd: "/other" });
  const [one, two] = dock(second.state).terminals;

  const restarted = reduce(second.state, { type: "terminal.restart", terminalId: one.id });
  const [fresh, kept] = dock(restarted.state).terminals;
  assert.equal(dock(restarted.state).terminals.length, 2, "the dead tab is replaced, not joined");
  assert.notEqual(fresh.id, one.id);
  assert.deepEqual({ cwd: fresh.cwd, status: fresh.status }, { cwd: "/repo", status: "running" });
  assert.equal(kept, two);
  assert.equal(dock(restarted.state).terminalId, fresh.id);
  assert.equal(dock(restarted.state).tab, fresh.id);
  assert.deepEqual(restarted.effects.slice(0, 2), [{ type: "terminal.close", terminalId: one.id }, { type: "terminal.start", terminalId: fresh.id, cwd: "/repo" }]);

  const away = reduce(second.state, { type: "terminal.restart", terminalId: one.id, taskId: "task-1" });
  assert.partialDeepStrictEqual(dock(away.state), { tab: two.id, terminalId: two.id });
  assert.deepEqual(away.effects.map((effect) => effect.type), ["terminal.close", "terminal.start"], "one that names its thread takes neither the dock nor the keyboard");

  assert.equal(reduce(second.state, { type: "terminal.restart", terminalId: "gone" }).state, second.state, "a shell already gone is left alone");
});

test("⌘W closes the terminal in front, then the dock behind it", () => {
  const opened = reduce(workspace({ lastFolder: "/repo" }), { type: "terminal.open" });
  const [terminal] = dock(opened.state).terminals;

  const closedShell = reduce(opened.state, { type: "view.close-tab" });
  assert.deepEqual(dock(closedShell.state).terminals, []);
  assert.deepEqual(closedShell.effects, [{ type: "terminal.close", terminalId: terminal.id }, { type: "focus-window" }], "what the closed shell was holding comes back to the window");
  assert.equal(dock(closedShell.state).tab, "home", "nothing is left in the dock but the picker");

  assert.equal(dock(reduce(closedShell.state, { type: "view.close-tab" }).state).open, false);
});

test("the applications this machine has are read on asking and kept while the next read runs", () => {
  const apps: InstalledApp[] = [{ id: "cursor", label: "Cursor", kind: "editor", icon: null }];

  const asked = reduce(workspace(), { type: "app.list" });
  assert.deepEqual(asked.effects, [{ type: "app.list" }]);
  assert.equal(asked.state.installedApps, null);

  const listed = reduce(asked.state, { type: "apps.listed", apps });
  assert.deepEqual(listed.state.installedApps, apps);
  assert.deepEqual(reduce(listed.state, { type: "app.list" }).state.installedApps, apps, "the list a menu draws stays while the next scan runs");
});
