import assert from "node:assert/strict";
import { test } from "vitest";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";
import type { PairedComputer } from "../../src/application/state/computers.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { ComputerLink } from "../../src/domain/computers.ts";
import { effectOf, task, workspace } from "./workspace-reducer-fixtures.mts";

function paired(id: string, remote: WorkspaceState, overrides: Partial<ComputerLink> = {}): PairedComputer {
  return { id, name: id, host: `${id}.tail.ts.net`, status: "connected", error: null, pairedAt: 1, ...overrides, state: remote };
}

function withComputers(state: WorkspaceState, computers: PairedComputer[]): WorkspaceState {
  return { ...state, computers: { ...state.computers, name: "This Mac", paired: computers } };
}

test("a coordinator stays in a narrowed list while a thread under it works in the project", () => {
  const state = workspace({
    projects: [{ id: "web", root: "/work/web" }, { id: "api", root: "/work/api" }],
    threads: [
      task("lead", { role: "coordinator", outcome: "finished" }),
      task("member", { parentId: "lead", projectId: "web" }),
      task("api-done", { projectId: "api", outcome: "finished" }),
    ],
  });
  const narrowed = reduce(state, { type: "view.set-activity-projects", projectIds: ["web"] });
  assert.equal(narrowed.effects.length, 1, "the choice is remembered");
  assert.deepEqual(deriveView(narrowed.state).activityThreads.priority.map((thread) => thread.id), ["lead"]);
  assert.equal(reduce(narrowed.state, { type: "view.set-activity-projects", projectIds: ["web"] }).state, narrowed.state);
});

test("the activity lists narrow to one project, a paired computer's included, and dismiss all keeps to it", () => {
  const remote = workspace({
    projects: [{ id: "remote-project", root: "/linux/app" }],
    threads: [task("remote-done", { projectId: "remote-project", outcome: "finished" }), task("remote-chat", { outcome: "finished" })],
  });
  const local = workspace({
    projects: [{ id: "web", root: "/work/web" }, { id: "api", root: "/work/api" }],
    threads: [task("web-done", { projectId: "web", outcome: "finished" }), task("api-done", { projectId: "api", outcome: "finished" })],
  });
  const state = withComputers(local, [paired("linux", remote, { capabilities: COMPUTER_CAPABILITIES })]);
  const priority = (next: WorkspaceState) => deriveView(next).activityThreads.priority.map((thread) => thread.id).sort();
  assert.deepEqual(priority(state), ["api-done", "remote-chat", "remote-done", "web-done"]);

  const web = reduce(state, { type: "view.set-activity-projects", projectIds: ["web"] }).state;
  assert.deepEqual(deriveView(web).activityProjects, ["web"]);
  assert.deepEqual(priority(web), ["web-done"]);
  const dismissedWeb = reduce(web, { type: "task.dismiss-all", projectId: "web" });
  assert.deepEqual(dismissedWeb.state.threads.map((thread) => thread.outcome), [undefined, "finished"], "another project's rows keep their dots");
  assert.equal(dismissedWeb.effects.some((effect) => effect.type === "computer.forward"), false, "no paired computer holds the project");

  const remoteOnly = reduce(state, { type: "view.set-activity-projects", projectIds: ["remote-project"] }).state;
  assert.deepEqual(priority(remoteOnly), ["remote-done"]);
  const dismissedRemote = reduce(remoteOnly, { type: "task.dismiss-all", projectId: "remote-project" });
  assert.equal(dismissedRemote.state.threads.every((thread) => thread.outcome === "finished"), true);
  const forward = effectOf(dismissedRemote, "computer.forward");
  assert.deepEqual(forward.inputs, [{ type: "task.dismiss-all", localOnly: true, projectId: "remote-project" }]);
  assert.deepEqual(reduce(remote, forward.inputs[0]).state.threads.map((thread) => thread.outcome), [undefined, "finished"]);

  const both = reduce(state, { type: "view.set-activity-projects", projectIds: ["api", "remote-project"] }).state;
  assert.deepEqual(priority(both), ["api-done", "remote-done"]);
  const dismissedBoth = reduce(both, { type: "task.dismiss-all", projectIds: ["api", "remote-project"] });
  assert.deepEqual(dismissedBoth.state.threads.map((thread) => thread.outcome), ["finished", undefined]);
  assert.deepEqual(effectOf(dismissedBoth, "computer.forward").inputs, forward.inputs, "a computer hears only of the projects it holds, by a field every build that can narrow knows");

  const gone = reduce(state, { type: "view.set-activity-projects", projectIds: ["removed"] }).state;
  assert.deepEqual(deriveView(gone).activityProjects, [], "a project no longer listed narrows nothing");
  assert.deepEqual(priority(reduce(state, { type: "view.set-activity-projects", projectIds: ["removed", "web"] }).state), ["web-done"], "nor does it widen what is still picked");
  assert.deepEqual(priority(gone), priority(state));
});

test("a host that cannot keep dismiss all to one project is told nothing rather than everything", () => {
  const older = COMPUTER_CAPABILITIES.filter((name) => name !== "command:task.dismiss-all:projectId");
  const remote = workspace({ projects: [{ id: "remote-project", root: "/linux/app" }], threads: [task("remote", { projectId: "remote-project", outcome: "finished" })] });
  const dismissed = reduce(withComputers(workspace(), [paired("older", remote, { capabilities: older })]), { type: "task.dismiss-all", projectId: "remote-project" });
  assert.equal(dismissed.effects.some((effect) => effect.type === "computer.forward"), false);
  assert.match(dismissed.state.actionError!, /older:/);
});

test("several computers can be picked at once, and picking every one is picking none", () => {
  const remote = (id: string) => workspace({ threads: [task(`${id}-thread`)] });
  const state = withComputers(workspace({ threads: [task("local")] }), ["one", "two"].map((id) => paired(id, remote(id))));
  const pick = (from: WorkspaceState, computers: string[]) => reduce(from, { type: "computers.filter", computers }).state;
  const listed = (next: WorkspaceState) => deriveView(next).activityThreads.threads.map((thread) => thread.id).sort();
  const two = pick(state, ["two", "this", "stranger"]);
  assert.deepEqual(two.computers.picked, ["this", "two"], "one that is not paired is no choice");
  assert.deepEqual(listed(two), ["local", "two-thread"]);
  assert.deepEqual(listed(pick(state, ["one", "two"])), ["one-thread", "two-thread"]);
  assert.deepEqual(pick(state, ["this", "one", "two"]).computers.picked, [], "so a computer paired later is listed too");
  assert.deepEqual(reduce(two, { type: "computers.forget", id: "one" }).state.computers.picked, [], "the picked ones are now every one");
  assert.deepEqual(reduce(pick(state, ["one", "two"]), { type: "computers.forget", id: "one" }).state.computers.picked, ["two"]);
});
