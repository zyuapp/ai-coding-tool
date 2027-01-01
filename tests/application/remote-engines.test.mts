import assert from "node:assert/strict";
import { test } from "vitest";
import { routeInput } from "../../src/application/computers.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { effectOf, workspace } from "./workspace-reducer-fixtures.mts";

test("a remote picker notices an external sign-in while Settings stays local", () => {
  const remote = workspace({ currentId: null, engineStatus: { codex: { access: "signed-out" } } });
  const links = [{ id: "linux", name: "Linux", host: "linux.tail.ts.net", status: "connected", error: null, pairedAt: 1 }] as const;
  const connected = reduce(workspace(), { type: "computers.changed", name: "Mac", links: [...links] });
  assert.deepEqual(reduce(connected.state, { type: "computers.changed", name: "Mac", links: [...links] }).effects, []);
  const mirrored = reduce(connected.state, { type: "computer.state", id: "linux", state: remote }).state;
  const state = reduce(mirrored, { type: "task.new", computerId: "linux" }).state;
  const read = effectOf(reduce(state, { type: "engine.read", picker: true }), "computer.forward");
  assert.equal(read.id, "linux");
  assert.deepEqual(read.inputs, [{ type: "engine.read", refresh: true }]);
  const checking = reduce(remote, read.inputs[0]);
  assert.deepEqual(checking.effects, read.inputs);
  assert.deepEqual(reduce(checking.state, read.inputs[0]).effects, []);
  const signIn = { type: "engine.sign-in", engine: "codex" } as const;
  assert.deepEqual(effectOf(reduce(state, { ...signIn, picker: true }), "computer.forward").inputs, [signIn]);
  assert.equal(routeInput(state, signIn).kind, "local");
  const ready = reduce(checking.state, { type: "engine.status", status: { codex: { access: "ready" } } }).state;
  const updated = reduce(state, { type: "computer.state", id: "linux", state: ready }).state;
  assert.equal(deriveView(state).engineAccess.codex.access, "signed-out");
  assert.equal(deriveView(updated).engineAccess.codex.access, "ready");
});
