import assert from "node:assert/strict";
import { rankedThread } from "../../src/domain/thread-storage.ts";
import { test } from "vitest";
import { projectMobileView } from "../../src/application/mobile-projection.ts";
import { emptyWorkspaceState, type WorkspaceState } from "../../src/application/workspace-state.ts";
import type { Thread } from "../../src/domain/thread.ts";

const NOW = 1_800_000_000_000;

function task(id: string, overrides: Partial<Thread> = {}): Thread {
  return rankedThread({
    id, title: id, engine: "claude", executionPolicy: "confirm", messages: [], continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: NOW }, createdAt: NOW - 60_000, updatedAt: NOW, ...overrides,
  });
}

function workspace(threads: Thread[], overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return { ...emptyWorkspaceState(), threads, projects: [{ id: "project-app", root: "/code/app", name: "App" }], ...overrides };
}

test("a site a thread asks to open waits on its own screen, its coordinator's, and the row that leads there", () => {
  const state = workspace([task("lead", { role: "coordinator" }), task("member", { parentId: "lead", title: "Docs" }), task("other")], {
    browserApproval: { approvalId: "a1", url: "https://example.com/", taskId: "member" },
  });
  const site = (currentId: string) => projectMobileView({ ...state, currentId }, NOW).thread?.site;
  assert.deepEqual([site("member")?.from, site("lead")?.from, site("lead")?.taskId, site("other")], [undefined, "Docs", "member", null]);
  const rows = projectMobileView(state, NOW).groups.flatMap((group) => group.threads);
  assert.deepEqual(rows.filter((row) => row.status === "awaiting-approval").map((row) => row.id), ["lead", "member"]);
});
