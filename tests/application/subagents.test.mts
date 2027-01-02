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

const session = { provider: "codex", value: "session-1" } as const;

/** A subagent on another engine's model that came back once, having spent something. */
function returned() {
  const started = starting(one(), { model: "gpt-6.2-sol" });
  const id = required(started.command).subagentId;
  const { state } = reduce(started.state, { type: "agent.events", events: [
    { type: "subagent.metadata", taskId: "t1", id, continuation: session },
    { type: "subagent.progress", taskId: "t1", id, description: "Check the parser", totalTokens: 100 },
  ] });
  return { id, working: state, state: finished(state, id).state };
}

const messaging = (state: WorkspaceState, subagent: string) => {
  const next = reduce(state, { type: "subagent.message", taskId: "t1", subagent, text: "And the lexer?" });
  const sent = next.effects.find((effect) => effect.type === "send-run-command");
  return { state: next.state, result: next.result, command: sent?.command as StartSubagentCommand | undefined };
};

test("a follow-up goes on from the subagent's own session, on its own model, and its next result comes back too", () => {
  const { id, state } = returned();
  const next = messaging(state, "Check the parser");
  assert.partialDeepStrictEqual(next.command, { subagentId: id, engine: "codex", model: "gpt-6.2-sol", prompt: "And the lexer?", followUp: { continuation: session, totalTokens: 100 } });
  const held = required(next.state.subagents.t1);
  assert.equal(held.length, 1);
  assert.partialDeepStrictEqual(held[0], { status: "working", activity: [{ kind: "message", text: "And the lexer?" }] });
  const again = finished({ ...next.state, pendingRuns: {}, queuedMessages: {} }, id);
  assert.ok(effectAt(again, "resolve-run-workspace"));
});

test("a thread is charged for each turn of a subagent once", () => {
  const { id, state } = returned();
  const more = reduce(messaging(state, id).state, { type: "agent.events", events: [{ type: "subagent.progress", taskId: "t1", id, description: "Check the parser", totalTokens: 130 }] });
  assert.deepEqual([state, more.state].map((at) => at.threads[0]?.usage?.["gpt-6.2-sol"]), [100, 130]);
});

test("a follow-up is refused for one being stopped, one that kept no session, and one nobody started", () => {
  const { id, working } = returned();
  const stopping = reduce(working, { type: "run.stop-process", taskId: "t1", processId: id }).state;
  const forgotten = two(false);
  for (const refused of [messaging(stopping, id), messaging(finished(forgotten.state, forgotten.ids[0]).state, forgotten.ids[0]), messaging(working, "someone else"), messaging(forgotten.state, "Check the parser")]) {
    assert.equal(refused.result?.ok, false);
    assert.equal(refused.command, undefined);
  }
});

test("a thread deleted for good takes its subagents' sessions with it, and one only archived keeps them", () => {
  const { state } = returned();
  const archived = reduce(state, { type: "task.archive", taskId: "t1" });
  const dropped = (effects: typeof archived.effects) => effects.flatMap((effect) => effect.type === "delete-sessions" ? effect.sessions : []);
  assert.deepEqual([archived, reduce(archived.state, { type: "task.clear-archive" })].map((next) => dropped(next.effects)), [[], [session]]);
});

test("archiving a thread stops the subagents working for it", () => {
  const { state, ids } = two(false);
  const archived = reduce(state, { type: "task.archive", taskId: "t1" });
  const stopped = archived.effects.flatMap((effect) => effect.type === "send-run-command" && effect.command.type === "stop-process" ? [effect.command.processId] : []);
  assert.deepEqual(stopped.sort(), [...ids].sort());
});
