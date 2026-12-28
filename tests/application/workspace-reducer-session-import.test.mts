import assert from "node:assert/strict";
import { test } from "vitest";
import { sessionImportRows, unloadedThread } from "../../src/application/session-import.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { BroughtSession } from "../../src/application/workspace-reducer/session-import.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { effectOf, required, run, task, workspace } from "./workspace-reducer-fixtures.mts";

const SHOP = { id: "shop", root: "/work/shop", workspaceId: "ws-shop", sortIndex: 0 };
const held = (id: string) => ({ continuation: { provider: "claude" as const, value: id }, continuationStatus: "available" as const, inheritedContinuation: true as const });
const brought = (id: string, place: Omit<BroughtSession, "thread"> = {}): BroughtSession => ({ thread: unloadedThread(task(id, held(`session-${id}`))), ...place });
const row = (state: WorkspaceState) => required(sessionImportRows(state.sessionImport)[0]);

function importing() {
  return run(workspace({ projects: [SHOP], threads: [task("mine", { sortIndex: 4, ...held("session-mine") })] }), [
    { type: "session-import.found", engine: "claude", count: 3 },
    { type: "session-import.run", engine: "claude" },
  ]);
}

test("an import brings each session in once, under its project and after what was there", () => {
  const started = reduce(run(workspace({ threads: [task("mine", held("session-mine"))], importedSessions: ["cleared"] }), [{ type: "session-import.found", engine: "claude", count: 1 }]), { type: "session-import.run", engine: "claude" });
  assert.deepEqual(effectOf(started, "session-import.import").known.sort(), ["cleared", "session-mine"], "a session whose thread was cleared is not brought back");
  assert.deepEqual(reduce(started.state, { type: "session-import.run", engine: "claude" }).effects, [], "one import at a time");

  const state = reduce(importing(), {
    type: "session-import.brought", engine: "claude", done: 3, total: 3, handled: ["session-a", "session-b", "session-c"], failed: ["Fix flaky coupon test"],
    sessions: [
      brought("a", { folder: { root: "/work/shop" }, workspace: { id: "ws-shop", root: "/work/shop", kind: "project" } }),
      brought("b", { folder: { root: "/work/gone", missing: true } }),
    ],
  }).state;
  const [mine, a, b] = state.threads;
  assert.equal(required(a).projectId, SHOP.id);
  assert.ok(required(mine).sortIndex! < required(a).sortIndex! && required(a).sortIndex! < required(b).sortIndex!);
  const gone = required(state.projects.find((project) => project.id === required(b).projectId));
  assert.equal(gone.missing, true);
  assert.ok(gone.sortIndex! > SHOP.sortIndex);
  assert.deepEqual(row(state).run, { done: 3, total: 3 });

  const done = reduce(state, { type: "session-import.done", engine: "claude" });
  assert.deepEqual(row(done.state), { engine: "claude", name: "Claude Code", says: "2 imported. “Fix flaky coupon test” couldn’t be read.", run: null, finished: true, canImport: false });
  assert.deepEqual(effectOf(done, "persist-preferences").preferences.importedSessions, ["session-a", "session-b", "session-c"]);

  const reopened = run(done.state, [{ type: "session-import.read" }, { type: "session-import.found", engine: "claude", count: 2 }]);
  assert.equal(row(reopened).says, "2 new sessions");
  assert.equal(row(reopened).canImport, true);
});

test("an import that stops says why and counts what is left", () => {
  const stopped = reduce(importing(), { type: "session-import.failed", engine: "claude", message: "The disk is full." });
  assert.equal(effectOf(stopped, "session-import.list").engine, "claude");
  const counted = reduce(stopped.state, { type: "session-import.found", engine: "claude", count: 2 }).state;
  assert.deepEqual({ says: row(counted).says, canImport: row(counted).canImport }, { says: "The disk is full.", canImport: true });
});

test("nothing is sent in a project whose folder is gone until the user says where it is", () => {
  const project = { id: "gone", root: "/work/gone", missing: true as const };
  const state = workspace({ projects: [project], threads: [task("a", { projectId: project.id, ...held("s") })], currentId: "a" });
  assert.deepEqual(deriveView(state).missingFolder, { projectId: project.id, canLocate: true });
  const refused = reduce(state, { type: "task.send", taskId: "a", text: "Carry on" });
  assert.deepEqual({ ok: refused.result?.ok, effects: refused.effects }, { ok: false, effects: [] });

  assert.equal(effectOf(reduce(state, { type: "project.locate", projectId: project.id }), "locate-project").projectId, project.id);
  const located = reduce(state, { type: "project.registered", projectId: project.id, workspace: { id: "ws", root: "/moved/gone", kind: "project" } }).state;
  assert.equal(deriveView(located).missingFolder, null);
  assert.equal(effectOf(reduce(located, { type: "task.send", taskId: "a", text: "Carry on" }), "resolve-run-workspace").workspace?.id, "ws");

  /** A folder put back where it was is the same path, so saving the editor unchanged still opens it. */
  assert.equal(effectOf(reduce(state, { type: "project.edit", projectId: project.id, root: project.root }), "register-project").root, project.root);
});
