import assert from "node:assert/strict";
import { test } from "vitest";
import type { DesktopAPI } from "../../src/contracts/ipc.ts";
import type { RuntimeDesktop } from "../../src/host/runtime-desktop.ts";
import type { WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import { projectEffects } from "../../src/host/project-effects.ts";
import { madeWorktree } from "../application/workspace-reducer-fixtures.mts";

test("creating a move destination leaves source changes in place and reports its name and project", async () => {
  const calls: Parameters<DesktopAPI["createWorktree"]>[0][] = [];
  const events: WorkspaceInput[] = [];
  const desktop = { createWorktree: async (input: Parameters<DesktopAPI["createWorktree"]>[0]) => { calls.push(input); return madeWorktree(); } } as unknown as RuntimeDesktop;
  const host = { desktop, storage: { getItem: () => null, setItem() {} }, dispatch: async (input: WorkspaceInput) => { events.push(input); }, environmentRefreshes: { current: new Map() }, scheduleSnoozeExpiry() {}, scheduleLimitReset() {}, scheduleIdleCompaction() {}, scheduleCoordinationWake() {}, scheduleToastDismissal() {} };
  await projectEffects["create-worktree"]({ type: "create-worktree", taskId: "thread", projectRoot: "/source/worktree", move: true, name: "Fix login", projectId: "source-project" }, host);
  assert.deepEqual(calls, [{ projectRoot: "/source/worktree", carryChanges: false }]);
  const event = events[0];
  assert.equal(event.type, "worktree.created");
  if (event.type !== "worktree.created") return;
  assert.equal(event.move, true);
  assert.equal(event.projectId, "source-project");
  assert.equal(event.worktree.name, "Fix login");
  await projectEffects["create-worktree"]({ type: "create-worktree", taskId: "thread", projectRoot: "/project" }, host);
  assert.equal(calls[1].carryChanges, true);
});

test("creation failure reports the thread so the reducer can retain its source checkout", async () => {
  const events: WorkspaceInput[] = [];
  const desktop = { createWorktree: async () => { throw new Error("No disk space"); } } as unknown as RuntimeDesktop;
  await projectEffects["create-worktree"]({ type: "create-worktree", taskId: "thread", projectRoot: "/project", move: true }, {
    desktop, storage: { getItem: () => null, setItem() {} }, dispatch: async (input) => { events.push(input); }, environmentRefreshes: { current: new Map() }, scheduleSnoozeExpiry() {}, scheduleLimitReset() {}, scheduleIdleCompaction() {}, scheduleCoordinationWake() {}, scheduleToastDismissal() {},
  });
  assert.deepEqual(events, [{ type: "worktree.failed", taskId: "thread", message: "Could not create the worktree: No disk space" }]);
});

test("a folder refused as missing is read again, so the next delete sees it", async () => {
  const events: WorkspaceInput[] = [];
  const found = { id: "wt1", root: "/worktrees/repo-wt1", repository: "/repo", branch: null, status: { changedFiles: 0, comparison: null } };
  const desktop = { releaseWorktree: async () => { throw new Error("Still there"); }, listManagedWorktrees: async (root?: string) => root === found.root ? [found] : [] } as unknown as RuntimeDesktop;
  await projectEffects["delete-worktree"]({ type: "delete-worktree", worktreeId: found.id, root: found.root, title: "wt1", missingOnly: true }, {
    desktop, storage: { getItem: () => null, setItem() {} }, dispatch: async (input) => { events.push(input); }, environmentRefreshes: { current: new Map() }, scheduleSnoozeExpiry() {}, scheduleLimitReset() {}, scheduleIdleCompaction() {}, scheduleCoordinationWake() {}, scheduleToastDismissal() {},
  });
  assert.deepEqual(events, [{ type: "worktrees.failed", root: found.root, message: "Still there" }, { type: "worktree.read", root: found.root, worktree: found }]);
});
