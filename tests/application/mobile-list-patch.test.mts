import assert from "node:assert/strict";
import { test } from "vitest";
import { applyMobilePatch, diffMobileView, leanPatch, projectMobileView } from "../../src/application/mobile-projection.ts";
import { emptyWorkspaceState } from "../../src/application/workspace-state.ts";
import { rankedThread } from "../../src/domain/thread-storage.ts";
import type { Thread } from "../../src/domain/thread.ts";

const NOW = 1_800_000_000_000;

function task(id: string, overrides: Partial<Thread> = {}): Thread {
  return rankedThread({
    id, title: id, engine: "claude", executionPolicy: "confirm", messages: [], continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: NOW }, createdAt: NOW - 60_000, updatedAt: NOW, ...overrides,
  });
}

function view(threads: Thread[]) {
  return projectMobileView({ ...emptyWorkspaceState(), threads, projects: [{ id: "project-app", root: "/code/app", name: "App" }] }, NOW);
}

test("the list sent as the rows that moved puts back the same view, its Priority rows included, and one naming a row not held does not fit", () => {
  const [a, b, c] = [task("a", { projectId: "project-app" }), task("b", { projectId: "project-app", outcome: "finished", outcomeUnread: true }), task("c")];
  const before = view([a, b, c]);
  const after = view([task("d"), { ...b, title: "Renamed" }, a]);
  assert.deepEqual(after.activity.priority.map((row) => row.id), ["b"]);
  const patch = leanPatch(before, diffMobileView(before, after)!);
  assert.deepEqual(patch.list?.rows.map((row) => row.id).sort(), ["b", "d"]);
  assert.equal(patch.groups ?? patch.activity, undefined);
  assert.deepEqual(applyMobilePatch(before, patch), after);
  assert.equal(applyMobilePatch({ ...before, groups: [], activity: { priority: [], running: [], threads: [], snoozed: [] } }, patch), null);
});
