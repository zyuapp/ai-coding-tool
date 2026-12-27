import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { NEW_THREAD_DRAFT } from "../../src/application/state/composer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { ManagedWorktree } from "../../src/domain/worktree.ts";
import { PROJECT, effectOf, heldWorktree, madeWorktree, projected, required, send, task } from "./workspace-reducer-fixtures.mts";

const made = madeWorktree("made");
const unread = { changedFiles: null, comparison: null };
const onDisk = (id: string): ManagedWorktree => ({ id, root: heldWorktree(id).root, repository: PROJECT.root, branch: null, status: { changedFiles: 0, comparison: null } });

/** Settings has listed the checkouts once, and one thread still works in the project's own. */
function listed(overrides: Partial<WorkspaceState> = {}) {
  return projected({ worktrees: [heldWorktree()], managedWorktrees: [onDisk("wt1")], threads: [task("local", { projectId: PROJECT.id })], ...overrides });
}

const creations: Record<string, (state: WorkspaceState) => WorkspaceState> = {
  "a thread starting in one": (state) => {
    const started = send({ ...state, currentId: null, draftProjectId: PROJECT.id, draftWorktree: true, prompts: { [NEW_THREAD_DRAFT]: "Fix it" } }, { id: made.workspaceId, kind: "worktree", root: made.root }, made).state;
    return { ...started, activeRuns: {} };
  },
  "a thread or a fork given one": (state) => {
    const asked = reduce(state, { type: "task.set-worktree", taskId: "local", worktree: true }).state;
    return reduce(asked, { type: "worktree.created", taskId: "local", worktree: made }).state;
  },
  "a thread moving to a new one": (state) => {
    const asked = reduce(state, { type: "task.move-worktree", taskId: "local", destination: { kind: "new" } }).state;
    return reduce(asked, { type: "worktree.created", taskId: "local", worktree: made, move: true, projectId: PROJECT.id }).state;
  },
};

for (const [how, create] of Object.entries(creations)) {
  test(`a worktree made by ${how} is deleted as a folder that exists, and takes other threads in`, () => {
    const state = create(listed({ threads: [task("local", { projectId: PROJECT.id }), task("other", { projectId: PROJECT.id })] }));
    assert.ok(state.threads.some((thread) => thread.worktreeId === made.id));
    assert.ok(state.managedWorktrees?.some((item) => item.id === "wt1"), "the list on screen stays while the new one joins it");
    const asked = reduce(state, { type: "worktree.confirm-delete", root: made.root });
    assert.equal(required(deriveView(asked.state).worktreeDeleteConfirmation).available, true);

    const moved = reduce(state, { type: "task.move-worktree", taskId: "other", destination: { kind: "worktree", id: made.id } }).state;
    assert.equal(moved.actionError, null);
    assert.equal(moved.threads.find((thread) => thread.id === "other")?.worktreeId, made.id);
  });
}

test("a list read before a worktree was made keeps it, and one read after says what is on disk", () => {
  const state = creations["a thread or a fork given one"]!(listed({ managedWorktrees: null }));
  const before = reduce(state, { type: "worktrees.loaded", worktrees: [onDisk("wt1")], since: made.createdAt - 1 }).state;
  assert.deepEqual(before.managedWorktrees?.map((item) => item.id), ["wt1", made.id]);
  const after = reduce(state, { type: "worktrees.loaded", worktrees: [onDisk("wt1")], since: made.createdAt + 1 }).state;
  assert.deepEqual(after.managedWorktrees?.map((item) => item.id), ["wt1"]);
});

test("a folder that looks missing is looked for on disk before the dialog says it is gone", () => {
  const state = listed({ managedWorktrees: [] });
  const root = heldWorktree().root;
  const asked = reduce(state, { type: "worktree.confirm-delete", root });
  assert.deepEqual(effectOf(asked, "read-worktree"), { type: "read-worktree", root });
  assert.equal(deriveView(asked.state).worktreeDeleteConfirmation, null);
  assert.equal(asked.state.worktreeManagementLoading, false, "the list does not read as loading for one folder");

  const found = reduce(asked.state, { type: "worktree.read", root, worktree: onDisk("wt1") }).state;
  assert.equal(required(deriveView(found).worktreeDeleteConfirmation).available, true);
  const gone = reduce(asked.state, { type: "worktree.read", root, worktree: null }).state;
  assert.equal(required(deriveView(gone).worktreeDeleteConfirmation).available, false);

  const cancelled = reduce(asked.state, { type: "worktree.confirm-delete", root: null }).state;
  assert.equal(deriveView(reduce(cancelled, { type: "worktree.read", root, worktree: null }).state).worktreeDeleteConfirmation, null);
});

test("a new worktree is not offered as safe to delete until it is read", () => {
  const state = creations["a thread or a fork given one"]!(listed());
  assert.deepEqual(state.managedWorktrees?.find((item) => item.id === made.id)?.status, unread);
  assert.ok(deriveView(state).worktreeSettings.safe.every((item) => item.id !== made.id));
});
