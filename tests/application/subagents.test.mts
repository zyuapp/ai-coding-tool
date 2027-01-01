import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import type { StartSubagentCommand } from "../../src/contracts/ipc.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { activeRun, effectAt, required, task, workspace } from "./workspace-reducer-fixtures.mts";

const ask = { type: "subagent.start", taskId: "t1", description: "Check the parser", prompt: "Read it" } as const;

function starting(state: WorkspaceState, overrides: { model?: string; engine?: "claude" | "codex" | "opencode" } = {}) {
  const next = reduce(state, { ...ask, ...overrides });
  const sent = next.effects.find((effect) => effect.type === "send-run-command");
  return { state: next.state, result: next.result, command: sent?.command as StartSubagentCommand | undefined };
}

const one = (overrides: Partial<Thread> = {}) => workspace({ threads: [task("t1", { model: "opus", effort: "high", executionPolicy: "autonomous", ...overrides })] });

const finished = (state: WorkspaceState, id: string, status: "completed" | "failed" | "stopped" = "completed") =>
  reduce(state, { type: "agent.events", events: [{ type: "subagent.finished", taskId: "t1", id, status, summary: `${id} says so` }] });

/** A thread with two subagents out. */
function two(running: boolean) {
  const first = starting(one());
  const second = starting(first.state);
  const state = running ? { ...second.state, activeRuns: { t1: activeRun("t1", "run-1") } } : second.state;
  return { state, ids: [required(first.command).subagentId, required(second.command).subagentId] as const };
}

test("a subagent runs on the model it is asked for, never with more say than its engine's nearest mode, and makes no thread", () => {
  const other = starting(one(), { model: "gpt-6.2-sol" });
  assert.partialDeepStrictEqual(other.command, { engine: "codex", model: "gpt-6.2-sol", policy: "autonomous" });
  assert.deepEqual(other.state.threads.map((thread) => thread.id), ["t1"]);
  assert.partialDeepStrictEqual(required(other.state.subagents.t1?.[0]), { engine: "codex", model: "gpt-6.2-sol", status: "working" });

  assert.partialDeepStrictEqual(starting(one()).command, { engine: "claude", model: "opus", effort: "high" }, "with none named it is the thread's own");
});

test("a subagent is refused out loud for a model nobody offers, for a coordinator, and past the cap", () => {
  for (const refused of [starting(one(), { model: "no-such-model" }), starting(one({ role: "coordinator" }))]) {
    assert.equal(refused.result?.ok, false);
    assert.equal(refused.command, undefined);
  }
  let state = one();
  let last = starting(state);
  for (let count = 0; count < 20 && last.result?.ok; count += 1) last = starting(state = last.state);
  assert.equal(last.result?.ok, false);
  const [working] = required(state.subagents.t1);
  assert.equal(starting(finished(state, required(working).id).state).result?.ok, true, "one ending makes room for the next");
});

test("results reach the run that is going, each of them", () => {
  const { state, ids } = two(true);
  const first = finished(state, ids[0]);
  const second = finished(first.state, ids[1]);
  const steered = [...first.effects, ...second.effects].flatMap((effect) => effect.type === "send-run-command" && effect.command.type === "steer" ? [effect.command] : []);
  assert.equal(steered.length, 2);
  assert.ok(ids.every((id, index) => required(steered[index]).prompt.includes(`${id} says so`) && steered[index]?.ownWork));
});

test("a result that comes back after the turn wakes the thread once, and the ones behind it wait their turn", () => {
  const { state, ids } = two(false);
  const first = finished(state, ids[0]);
  assert.ok(effectAt(first, "resolve-run-workspace"));
  const second = finished(first.state, ids[1]);
  assert.equal(second.effects.some((effect) => effect.type === "resolve-run-workspace"), false, "no second run starts beside the first");
  assert.ok(second.state.queuedMessages.t1?.some((message) => message.origin?.kind === "subagent" && message.origin.id === ids[1]), "it is held, not lost");
});

test("a stopped subagent tells a run that may be waiting on it, and wakes nobody otherwise", () => {
  const live = two(true);
  assert.ok(finished(live.state, live.ids[0], "stopped").effects.some((effect) => effect.type === "send-run-command"));
  const idle = two(false);
  const after = finished(idle.state, idle.ids[0], "stopped");
  assert.equal(after.effects.some((effect) => effect.type === "resolve-run-workspace"), false);
  assert.equal(after.state.queuedMessages.t1?.length ?? 0, 0);
});

test("archiving a thread stops the subagents working for it", () => {
  const { state, ids } = two(false);
  const archived = reduce(state, { type: "task.archive", taskId: "t1" });
  const stopped = archived.effects.flatMap((effect) => effect.type === "send-run-command" && effect.command.type === "stop-process" ? [effect.command.processId] : []);
  assert.deepEqual(stopped.sort(), [...ids].sort());
});
