import assert from "node:assert/strict";
import { test } from "vitest";
import { routeInput } from "../../src/application/computers.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { promptKey, type PairedComputer, type WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { ComputerLink } from "../../src/domain/computers.ts";
import { task, workspace } from "./workspace-reducer-fixtures.mts";

const link = (id: string, overrides: Partial<ComputerLink> = {}): ComputerLink => ({ id, name: id, host: `${id}.tail.ts.net`, status: "connected", error: null, pairedAt: 1, ...overrides });

/** A paired computer with a workspace of its own: one project, and one thread in it. */
function paired(id: string, remote: WorkspaceState, overrides: Partial<ComputerLink> = {}): PairedComputer {
  return { ...link(id, overrides), state: remote };
}

const remoteState = workspace({
  projects: [{ id: "remote-project", root: "/linux/app", workspaceId: "ws-remote" }],
  threads: [],
});

function withComputers(state: WorkspaceState, computers: PairedComputer[], extra: Partial<WorkspaceState["computers"]> = {}): WorkspaceState {
  return { ...state, computers: { ...state.computers, name: "This Mac", paired: computers, ...extra } };
}

test("a new thread or a send that names its computer goes there whatever is on screen, and nowhere once that computer is not paired", () => {
  const empty = workspace({ projects: [], threads: [] });
  const state = withComputers(workspace({ threads: [task("local")], currentId: "local" }), [paired("linux", empty), paired("air", empty)], { active: "air" });
  const started = reduce(state, { type: "task.new", computerId: "linux" });
  assert.equal(started.state.computers.active, "linux");
  assert.deepEqual(started.effects.find((effect) => effect.type === "computer.forward" && effect.id === "linux"), { type: "computer.forward", id: "linux", inputs: [{ type: "view.set-focused", focused: state.focused }, { type: "task.new" }] }, "a build that never heard of the name takes it as its own new thread");
  assert.equal(reduce(state, { type: "task.new", computerId: "this" }).state.computers.active, null);
  const sent = routeInput(state, { type: "task.send", text: "Go", computerId: "linux" });
  assert.deepEqual(sent.kind === "computer" && [sent.computer.id, sent.inputs], ["linux", [{ type: "task.send", text: "Go" }]]);
  for (const alone of [state, withComputers(state, [])]) {
    assert.equal(routeInput(alone, { type: "task.new", computerId: "gone" }).kind, "refuse");
    assert.equal(routeInput(alone, { type: "task.send", text: "Go", computerId: "gone" }).kind, "refuse");
  }
});

test("a new thread being written for a paired computer stays its own while the line is down, and is refused rather than started here", () => {
  const drafting = { ...remoteState, draftProjectId: "remote-project" };
  const shown = withComputers(workspace({ threads: [task("local")], currentId: "local", prompts: { [promptKey(drafting)]: "Run the tests" } }), [paired("linux", drafting)], { active: "linux" });
  const dropped = reduce(shown, { type: "computers.changed", name: "This Mac", links: [link("linux", { status: "offline" })] }).state;
  const view = deriveView(dropped);
  assert.equal(view.currentThread, undefined);
  assert.equal(view.activeComputer?.status, "offline");
  assert.equal(view.startProjects.find((project) => project.id === view.currentProject?.id)?.id, "remote-project", "the draft still names its project");
  assert.equal(reduce(dropped, { type: "view.dock-keys", tab: null }).state.actionError, null, "moving focus around that draft is no error");
  const refused = reduce(dropped, { type: "task.send", attachments: [] });
  assert.equal(refused.state.actionError, "linux is offline.");
  assert.deepEqual(refused.effects, []);
  assert.equal(refused.state.prompts[promptKey(drafting)], "Run the tests");
});

test("a computer that restarts under a new thread being written for it is asked for that draft again, and a dropped line alone is not", () => {
  const drafting = { ...remoteState, threads: [task("remote-thread")], draftProjectId: "remote-project" };
  const shown = withComputers(workspace(), [paired("linux", drafting, { status: "offline" })], { active: "linux" });
  const back = reduce(shown, { type: "computers.changed", name: "This Mac", links: [link("linux")] }).state;
  const asked = (currentId: string | null, from = back) => reduce(from, { type: "computer.state", id: "linux", state: { ...drafting, currentId } });
  assert.deepEqual(asked("remote-thread").effects, [{ type: "computer.forward", id: "linux", inputs: [{ type: "task.new", projectId: "remote-project" }] }]);
  assert.deepEqual(asked(null).effects, []);
  assert.deepEqual(asked("remote-thread", asked(null).state).effects, [], "a thread opened there later is followed");
});
