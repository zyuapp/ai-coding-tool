import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { projectMobileView } from "../../src/application/mobile-projection.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { parseThreadStore, serializeThreadStore } from "../../src/domain/thread-storage.ts";
import { activeRun, task, workspace } from "./workspace-reducer-fixtures.mts";

const at = 1_800_000_000_000;

function rows(state: WorkspaceState) {
  const { pinned, priority, running, threads, snoozed } = deriveView(state).activityThreads;
  const ids = (list: { id: string }[]) => list.map((thread) => thread.id);
  return { pinned: ids(pinned), priority: ids(priority), running: ids(running), threads: ids(threads), snoozed: ids(snoozed) };
}

test("a pinned thread keeps its place through every state until it is unpinned, then goes where its state calls for", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  try {
    let state = workspace({ threads: [task("first"), task("chat", { snoozedUntil: at + 3_600_000 }), task("done", { outcome: "finished" })] });
    state = reduce(state, { type: "task.set-pinned", taskId: "first", pinned: true }).state;
    clock.mockReturnValue(at + 1);
    state = reduce(state, { type: "task.set-pinned", taskId: "chat", pinned: true }).state;
    assert.deepEqual(rows(state), { pinned: ["first", "chat"], priority: ["done"], running: [], threads: [], snoozed: [] }, "a new pin goes last, awake");

    const working = { ...state, activeRuns: { first: activeRun("first", "r1") } };
    const blocked = { ...state, activeRuns: { first: activeRun("first", "r1", { status: "awaiting-approval" }) } };
    const finished = { ...state, threads: state.threads.map((thread) => thread.id === "first" ? { ...thread, outcome: "failed" as const, outcomeUnread: true as const, rankedAt: at + 9 } : thread) };
    for (const next of [working, blocked, finished]) assert.deepEqual(rows(next).pinned, ["first", "chat"]);

    assert.equal(reduce(finished, { type: "task.snooze", taskId: "first", hours: 1 }).state.threads, finished.threads, "snoozing would take it out of Pinned");
    const dismissed = reduce(finished, { type: "task.dismiss-all" }).state;
    assert.deepEqual(dismissed.threads.map((thread) => thread.outcome), ["failed", undefined, undefined], "Dismiss all is Priority's");

    const unpin = (next: WorkspaceState) => rows(reduce(next, { type: "task.set-pinned", taskId: "first", pinned: false }).state);
    assert.deepEqual(unpin(working).running, ["first"]);
    assert.deepEqual(unpin(finished).priority, ["first", "done"]);
    assert.deepEqual(unpin(state).threads, ["first"]);

    const archived = reduce(state, { type: "task.archive", taskId: "first" }).state;
    assert.deepEqual(rows(reduce(archived, { type: "task.restore", taskId: "first" }).state).pinned, ["chat"], "a restored thread is not pinned again");
  } finally { clock.mockRestore(); }
});

test("only a thread with a row of its own can be pinned, and a pin outlives a restart", () => {
  const state = workspace({
    threads: [task("lead", { role: "coordinator" }), task("member", { parentId: "lead" }), task("side"), task("gone", { archivedAt: 1 })],
    sideChats: [{ id: "side", sourceThreadId: "lead", error: null }],
  });
  for (const taskId of ["member", "side", "gone"]) {
    const refused = reduce(state, { type: "task.set-pinned", taskId, pinned: true });
    assert.ok(refused.state.actionError, taskId);
    assert.equal(refused.state.threads.some((thread) => thread.pinnedAt !== undefined), false, taskId);
  }
  const pinned = reduce(state, { type: "task.set-pinned", taskId: "lead", pinned: true }).state;
  assert.deepEqual(rows(pinned).pinned, ["lead"], "a coordinator is pinned with its threads under it");
  const stored = parseThreadStore(serializeThreadStore({ version: 2, projects: [], worktrees: [], lastFolder: null, tasks: pinned.threads }));
  assert.ok(stored.ok);
  assert.equal(stored.data.tasks[0].pinnedAt, pinned.threads[0].pinnedAt);
});

test("pinned threads lead the phone's Threads, marked, however old they are, and offer no Dismiss", () => {
  const recent = Array.from({ length: 120 }, (_, index) => task(`t${index}`, { updatedAt: at - index }));
  const state = workspace({ threads: [...recent, task("old", { outcome: "finished", pinnedAt: 1, createdAt: 1, updatedAt: 1 }), task("lead", { role: "coordinator" }), task("member", { parentId: "lead" })] });
  const view = projectMobileView(state, at);
  const [first, second] = view.activity.threads;
  assert.deepEqual([first?.id, first?.pinned, first?.attention], ["old", true, false]);
  assert.equal(second?.pinned, false, "a row that is not pinned can be");
  assert.equal(view.activity.priority.some((thread) => thread.id === "old"), false);
  assert.equal(view.groups.flatMap((group) => group.threads).find((thread) => thread.id === "member")?.pinned, undefined, "a thread under a coordinator has no pin to offer");
});
