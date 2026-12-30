import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { PROJECT, activeRun, heldWorktree, projected, required, task } from "./workspace-reducer-fixtures.mts";

const NEXT = { id: "next", root: "/work/next", workspaceId: "ws-next" };

/** A chat with a run going, and a project to move it into. */
function chatting(patch: Partial<WorkspaceState> = {}): WorkspaceState {
  return projected({
    currentId: "chat",
    projects: [{ ...PROJECT }, NEXT],
    activeRuns: { chat: activeRun("chat", "run-1") },
    threads: [task("chat", { projectId: undefined, continuation: { provider: "claude", value: "session" }, continuationStatus: "available" }), task("other", { projectId: PROJECT.id })],
    ...patch,
  });
}

const settle = (state: WorkspaceState, taskId = "chat", status: "succeeded" | "cancelled" = "succeeded") => reduce(state, { type: "run.event", event: { type: "run.status", taskId, runId: "run-1", sequence: 1, status } });
const threadIn = (state: WorkspaceState, id: string) => required(state.threads.find((thread) => thread.id === id));
const lastWords = (state: WorkspaceState, id: string) => threadIn(state, id).messages.at(-1)?.text ?? "";
const effect = (transition: WorkspaceTransition, type: string) => transition.effects.find((item) => item.type === type);
const accepted = (state: WorkspaceState, input: WorkspaceInput) => {
  const next = reduce(state, input);
  assert.notEqual(next.result?.ok, false, next.state.actionError ?? "refused");
  return next.state;
};

test("a chat moves itself into a project once its turn ends, and goes on there with what it was told", () => {
  const asked = accepted(chatting(), { type: "task.move-project", taskId: "chat", project: "next", afterRun: true, then: "Build it" });
  assert.equal(threadIn(asked, "chat").projectId, undefined, "until the turn ends it works where it was");
  const settled = settle(asked);
  assert.equal(threadIn(settled.state, "chat").projectId, "next");
  assert.partialDeepStrictEqual(effect(settled, "resolve-run-workspace"), { workspace: { root: NEXT.root } }, "its next turn runs in the project");

  const stopped = settle(asked, "chat", "cancelled");
  assert.equal(threadIn(stopped.state, "chat").projectId, "next");
  assert.equal(effect(stopped, "resolve-run-workspace"), undefined, "a turn the user stopped goes no further");
});

test("a move into a project is refused where it cannot land, and checked again when the turn ends", () => {
  const refused = (state: WorkspaceState, project = "next") => reduce(state, { type: "task.move-project", taskId: "chat", project }).result?.ok === false;
  const idle = chatting({ activeRuns: {} });
  assert.ok(!refused(idle));
  assert.ok(refused(idle, "nowhere"));
  assert.ok(refused(chatting()), "one at work is not pulled out from under its run");
  assert.ok(refused(chatting({ activeRuns: {}, projects: [{ ...NEXT, missing: true }] })));
  assert.ok(refused(chatting({ activeRuns: {}, worktrees: [heldWorktree()], threads: [task("chat", { projectId: PROJECT.id, worktreeId: "wt1" })] })), "a worktree belongs to its project");

  const waiting = accepted(chatting(), { type: "task.move-project", taskId: "chat", project: "next", afterRun: true, then: "Build it" });
  const gone = settle({ ...waiting, projects: [{ ...PROJECT }] });
  assert.match(lastWords(gone.state, "chat"), /^Did not move\./);
  assert.equal(effect(gone, "resolve-run-workspace"), undefined);
});

test("a thread moving its project's folder waits for its own turn, holds its queue until the folder lands, and goes on there", () => {
  const working = chatting({ threads: [task("chat", { projectId: PROJECT.id }), task("other", { projectId: PROJECT.id })] });
  const command = { type: "project.move-folder", projectId: PROJECT.id, root: "/work/renamed", afterRun: "chat", then: "Run the tests" } as const;
  assert.equal(reduce({ ...working, activeRuns: { ...working.activeRuns, other: activeRun("other", "run-2") } }, command).result?.ok, false, "another thread at work there would lose its folder");

  const settled = settle(accepted(working, command));
  const moving = effect(settled, "move-project-folder");
  assert.ok(moving?.type === "move-project-folder" && moving.root === "/work/renamed");
  const queued = reduce(settled.state, { type: "task.send", taskId: "chat", text: "Also this", attachments: [] });
  assert.equal(effect(queued, "resolve-run-workspace"), undefined, "nothing starts in a folder on its way elsewhere");

  const workspace = { id: PROJECT.workspaceId!, kind: "project" as const, root: "/work/renamed" };
  const landed = reduce(queued.state, { type: "project.folder-landed", projectId: PROJECT.id, taskId: "chat", then: moving.then, workspace });
  assert.equal(landed.state.projects.find((project) => project.id === PROJECT.id)?.root, "/work/renamed");
  assert.equal(threadIn(landed.state, "other").projectId, PROJECT.id, "every thread stays with the project");
  assert.ok(effect(landed, "resolve-run-workspace"));

  const failed = reduce(settled.state, { type: "project.folder-landed", projectId: PROJECT.id, taskId: "chat", then: moving.then, message: "There is already something there." });
  assert.match(lastWords(failed.state, "chat"), /already something there/);
  assert.equal(effect(failed, "resolve-run-workspace"), undefined, "what was to follow the move does not run without it");
});

test("a folder found elsewhere heals its project, one that is gone marks it, and its return clears that", () => {
  const workspace = { id: PROJECT.workspaceId!, kind: "project" as const, root: PROJECT.root };
  const project = (state: WorkspaceState) => state.projects.find((item) => item.id === PROJECT.id);
  const gone = accepted(chatting(), { type: "project.folder-seen", workspace, missing: true });
  assert.equal(project(gone)?.missing, true);
  const healed = accepted(gone, { type: "project.folder-seen", workspace: { ...workspace, root: "/work/renamed" }, missing: false });
  assert.deepEqual([project(healed)?.root, project(healed)?.missing], ["/work/renamed", undefined]);
});

test("a new folder where a moved project used to be is a project of its own", () => {
  const app = { id: "ws-app", kind: "project" as const, root: "/work/app" };
  const opened = accepted(projected({ projects: [] }), { type: "project.opened", workspace: app });
  const moved = accepted(opened, { type: "project.folder-seen", workspace: { ...app, root: "/work/renamed" }, missing: false });
  const both = accepted(moved, { type: "project.opened", workspace: { ...app, id: "ws-new" } });
  assert.equal(new Set(both.projects.map((project) => project.id)).size, 2, "though a project goes by the id its first path made");
  assert.deepEqual(both.projects.map((project) => project.root).sort(), ["/work/app", "/work/renamed"]);
});
