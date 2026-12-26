import assert from "node:assert/strict";
import { test } from "vitest";
import { createRemoteWorkspaceReader } from "../../src/application/remote-workspace.ts";
import { applyWorkspacePatches } from "../../src/application/workspace-patches.ts";
import { emptyWorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { task } from "./workspace-reducer-fixtures.mts";

test("older snapshots acquire defaults without changing the replica patches are based on", () => {
  const read = createRemoteWorkspaceReader();
  const wire = { threads: [task("old")], projects: [], currentId: "old", docks: { old: { open: true, panels: [], tab: "home" } } };
  const first = read(wire);
  assert.equal(deriveView(first).currentThread?.id, "old");
  assert.deepEqual(first.sideChats, []);
  assert.deepEqual(first.goals, {});
  assert.deepEqual(first.docks.old?.terminals, []);
  assert.equal(Object.hasOwn(wire, "goals"), false);
  const patched = applyWorkspacePatches<unknown>(wire, [
    { path: ["docks", "old", "terminals"], value: [] },
    { path: ["threads"], splice: { index: 1, deleteCount: 0, items: [task("next")] } },
  ]);
  const second = read(patched);
  assert.equal(second.threads[1]?.id, "next");
  assert.equal(second.sideChats, first.sideChats);
  assert.equal(second.goals, first.goals);
  const removed = read(applyWorkspacePatches(patched, [{ path: ["docks", "old", "terminals"], remove: true }]));
  assert.deepEqual(removed.docks.old?.terminals, []);
});

test("a host whose sidebar filters are still single choices is read, not refused", () => {
  const { picked: _picked, ...computers } = emptyWorkspaceState().computers;
  const { activityProjects: _activityProjects, ...state } = emptyWorkspaceState();
  const host = createRemoteWorkspaceReader()({ ...state, activityProject: "web", computers: { ...computers, filter: "linux" } });
  assert.deepEqual([host.computers.picked, host.activityProjects], [[], []]);
});

test("compatible snapshots and unchanged branches preserve references, including unfamiliar fields", () => {
  const read = createRemoteWorkspaceReader();
  const wire = { ...emptyWorkspaceState(), future: { enabled: true } };
  assert.equal(read(wire), wire);
  assert.equal(read(wire), wire);
  const moved = read({ ...wire, composerFocus: 2 });
  assert.equal(moved.threads, wire.threads);
  assert.equal(moved.docks, wire.docks);
  assert.equal((moved as typeof wire).future, wire.future);
  assert.throws(() => read({ ...wire, threads: null }), /collection/);
});


test("older collection records get required-field defaults while identity and unchanged records are preserved", () => {
  const read = createRemoteWorkspaceReader();
  const current = task("current");
  const old = { id: "old", engine: "claude", messages: [] };
  const wire = { threads: [old, current], projects: [{ id: "project", root: "/repo" }], sideChats: [{ id: "side", sourceThreadId: "old" }] };
  const normalized = read(wire);
  assert.equal(normalized.threads[0]?.executionPolicy, "confirm");
  assert.deepEqual(normalized.threads[0]?.lastChangeSnapshot, { files: [], capturedAt: 0 });
  assert.equal(normalized.sideChats[0]?.error, null);
  assert.equal(normalized.threads[1], current);
  assert.equal(read(wire), normalized);
  assert.equal(read({ ...wire, composerFocus: 1 }).threads, normalized.threads);
  assert.equal(Object.hasOwn(old, "executionPolicy"), false);
  assert.throws(() => read({ threads: [{ title: "missing identity" }] }), /identity/);
});

test("a newer build's model, effort, mode or engine is kept as it was sent, and only marks this build has none for are left out", () => {
  const read = createRemoteWorkspaceReader();
  const known = task("known", { role: "coordinator", model: "opus", effort: "high" });
  const proposal = (id: string, model?: string, engine?: unknown) => ({ id, title: `S ${id}`, prompt: "Do it", place: { worktree: false }, proposedAt: 1, ...(model ? { model } : {}), ...(engine === undefined ? {} : { engine }) });
  const wire = { ...emptyWorkspaceState(), threads: [
    known,
    task("newer", { role: "designer", model: "opus-next", effort: "galaxy", outcome: "celebrated", executionPolicy: "yolo", threadModel: { model: "opus-next" }, proposals: [proposal("p1"), proposal("p2", "opus-next"), proposal("p3", "gemini-next", "gemini"), proposal("p4", "opus", 7)] } as never),
    task("elsewhere", { engine: "gemini" } as never),
  ] };
  const { threads } = read(wire);
  assert.deepEqual(threads.map((thread) => thread.id), ["known", "newer", "elsewhere"], "a thread on an engine this build does not know is still listed, to be read");
  assert.equal(threads[0], known, "a thread with nothing to leave out is handed on as it came");
  const newer = threads[1]!;
  assert.deepEqual([newer.role, newer.outcome], [undefined, undefined], "a role or verdict this build has no mark for is left out");
  assert.deepEqual([newer.model, newer.effort, newer.executionPolicy, newer.threadModel?.model], ["opus-next", "galaxy", "yolo", "opus-next"], "what it runs on is kept as sent, never swapped for this build's defaults");
  assert.deepEqual(newer.proposals?.map((item) => item.id), ["p1", "p2", "p3"], "a suggestion naming a model or engine this build does not know is still shown, and one it cannot read is left out");
  assert.equal(newer.proposals?.[2]?.engine, "gemini", "with its engine as sent");
  assert.equal(threads[2]!.engine, "gemini");
  assert.equal(read({ ...wire }).threads, threads, "and the list is read once while it does not move");
});

test("a thread on an engine only a newer build knows is shown read-only, and a send typed for it is refused", () => {
  const read = createRemoteWorkspaceReader();
  const remote = read({ ...emptyWorkspaceState(), threads: [task("g1", { title: "Gemini work", engine: "gemini" } as never)], currentId: "g1" });
  const local = emptyWorkspaceState();
  const state = { ...local, computers: { ...local.computers, name: "Mac", active: "linux", paired: [{ id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, state: remote }] } };
  const view = deriveView(state);
  assert.equal(view.currentThread?.id, "g1");
  assert.equal(view.unopenable, "Runs on gemini, which this version can't open. Update to work in it here.");
  const sent = reduce(reduce(state, { type: "view.set-prompt", prompt: "hello" }).state, { type: "task.send", attachments: [] });
  assert.equal(sent.effects.some((effect) => effect.type === "computer.forward"), false, "nothing goes to that computer");
  assert.equal(sent.state.actionError, view.unopenable);
});

test("a paired computer's simulator stays off this Mac's panel, which says why instead", () => {
  const read = createRemoteWorkspaceReader();
  const device = { udid: "REMOTE", name: "iPhone 17", runtime: "iOS 26.4", state: "booted" as const };
  const remote = read({ ...emptyWorkspaceState(), threads: [task("t1")], currentId: "t1", simulator: { availability: { status: "available" }, devices: [device], booting: [], errors: {}, driver: null, orientations: {} }, docks: { t1: { open: true, expanded: false, panels: ["simulator"], tab: "simulator", workflowId: null, browserTabs: [], browserTabId: null, terminals: [], terminalId: null, simulatorId: "REMOTE", threadTabs: [], subjects: {} } } });
  const local = emptyWorkspaceState();
  const view = deriveView({ ...local, computers: { ...local.computers, name: "Mac", active: "linux", paired: [{ id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, state: remote }] } });
  assert.equal(view.simulator.availability.status, "unsupported");
  assert.deepEqual(view.simulator.devices, []);
  assert.equal(view.simulatorId, null);
});
