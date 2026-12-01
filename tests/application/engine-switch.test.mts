import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce, type WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { parseThreadStore, serializeThreadStore } from "../../src/domain/thread-storage.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { activeRun, effectOf, run, task, workspace } from "./workspace-reducer-fixtures.mts";

const WORKSPACE = { id: "projectless", kind: "projectless", root: "/tmp" } as const;

function thread(state: WorkspaceState): Thread {
  return state.threads.find((item) => item.id === "a")!;
}

/** Sends `text` in thread a and answers the run with `events`, returning the start command and the state after. */
function turn(state: WorkspaceState, text: string, events: Array<Record<string, unknown>>) {
  const sending = reduce(run(state, [{ type: "view.set-prompt", taskId: "a", prompt: text }]), { type: "task.send", taskId: "a" });
  const resolved = reduce(sending.state, { type: "run.resolved", pendingId: effectOf(sending, "resolve-run-workspace").pendingId, workspace: WORKSPACE });
  const command = effectOf(resolved, "start-run").command;
  const inputs = [...events, { type: "run.status", status: "succeeded" }].map((event, index) => ({ type: "run.event", event: { ...event, taskId: "a", runId: command.runId, sequence: index + 1 } }) as WorkspaceInput);
  return { command, state: run(resolved.state, inputs) };
}

const started = workspace({
  currentId: "a",
  threads: [task("a", {
    model: "opus",
    continuation: { provider: "claude", value: "session-1" },
    continuationStatus: "available",
    messages: [
      { id: "m1", kind: "user", text: "Fix the login bug", at: 1 },
      { id: "m2", kind: "tool", text: "Edit", detail: JSON.stringify({ file_path: "/repo/auth.ts" }), at: 2 },
      { id: "m3", kind: "assistant", text: "Fixed the token check in auth.ts", answer: true, at: 3 },
    ],
  })],
});

test("a thread moved to another engine hands it everything, and a move back hands its parked session only what it missed", () => {
  const onCodex = reduce(started, { type: "task.set-model", taskId: "a", engine: "codex", model: "gpt-6.2-sol" }).state;
  assert.equal(thread(onCodex).engine, "codex");
  assert.equal(thread(onCodex).continuation, undefined, "Codex starts a session of its own");
  assert.deepEqual(thread(onCodex).parkedSessions?.claude, { continuation: { provider: "claude", value: "session-1" }, seenThrough: "m3" });
  assert.equal(thread(onCodex).messages.at(-1)?.text, "Switched from Claude to Codex");

  const first = turn(onCodex, "Now add a test", [
    { type: "continuation.updated", continuation: { provider: "codex", value: "thread-1" } },
    { type: "assistant.delta", messageId: "r1", text: "Added auth.test.ts" },
  ]);
  assert.equal(first.command.engine, "codex");
  assert.equal(first.command.continuation, undefined);
  assert.match(first.command.prompt, /Fix the login bug[\s\S]*auth\.ts[\s\S]*Fixed the token check[\s\S]*<\/thread-handoff>\n\nNow add a test$/);
  assert.doesNotMatch(first.command.prompt, /Switched from/, "the app's own notices are not the conversation");
  assert.equal(first.command.prompt.split("Now add a test").length, 2, "the turn's own message is the prompt, not part of what it missed");
  assert.equal(thread(first.state).handoff, undefined, "a run that answered has heard it");

  const again = turn(first.state, "Run it", []);
  assert.equal(again.command.prompt, "Run it", "once heard, it is not sent again");

  const back = reduce(again.state, { type: "task.set-model", taskId: "a", engine: "claude", model: "opus" }).state;
  assert.deepEqual(thread(back).continuation, { provider: "claude", value: "session-1" });
  assert.equal(thread(back).parkedSessions?.claude, undefined);
  assert.deepEqual(thread(back).parkedSessions?.codex?.continuation, { provider: "codex", value: "thread-1" });

  const resumed = turn(back, "Ship it", []);
  assert.deepEqual(resumed.command.continuation, { provider: "claude", value: "session-1" }, "Claude resumes the session it left");
  assert.match(resumed.command.prompt, /another agent worked in it[\s\S]*Now add a test[\s\S]*Added auth\.test\.ts[\s\S]*Run it[\s\S]*Ship it$/);
  assert.doesNotMatch(resumed.command.prompt, /Fix the login bug/, "what the session already saw is not sent again");
});

test("a run that never reached the engine leaves the handoff for the next one", () => {
  const onCodex = reduce(started, { type: "task.set-model", taskId: "a", engine: "codex", model: "gpt-6.2-sol" }).state;
  const sending = reduce(run(onCodex, [{ type: "view.set-prompt", taskId: "a", prompt: "Go" }]), { type: "task.send", taskId: "a" });
  const resolved = reduce(sending.state, { type: "run.resolved", pendingId: effectOf(sending, "resolve-run-workspace").pendingId, workspace: WORKSPACE });
  const { runId } = effectOf(resolved, "start-run").command;
  const failed = reduce(resolved.state, { type: "run.event", event: { type: "run.status", taskId: "a", runId, sequence: 1, status: "failed", message: "Codex would not start" } }).state;
  assert.deepEqual(thread(failed).handoff, {});
});

test("a thread changes engine only between runs, and a switch undone before anything is said leaves no notice", () => {
  assert.equal(deriveView(started).engineLocked, false);
  const busy = { ...started, activeRuns: { a: activeRun("a", "run-a") } };
  assert.equal(deriveView(busy).engineLocked, true);
  assert.equal(reduce(busy, { type: "task.set-model", taskId: "a", engine: "codex", model: "gpt-6.2-sol" }).state, busy);

  const there = reduce(started, { type: "task.set-model", engine: "codex", model: "gpt-6.2-sol" }).state;
  assert.equal(there.draftEngine, "codex", "the draft follows the thread on screen, as with any model");
  const undone = reduce(there, { type: "task.set-model", engine: "claude", model: "opus" }).state;
  assert.deepEqual(thread(undone).messages, thread(started).messages);
  assert.deepEqual(thread(undone).continuation, { provider: "claude", value: "session-1" });
  assert.equal(thread(undone).handoff, undefined, "nothing happened that Claude missed");
});

test("parked sessions and a waiting handoff survive a restart", () => {
  const onCodex = reduce(started, { type: "task.set-model", taskId: "a", engine: "codex", model: "gpt-6.2-sol" }).state;
  const parsed = parseThreadStore(serializeThreadStore({ version: 2, projects: [], worktrees: [], lastFolder: null, tasks: onCodex.threads }));
  assert.ok(parsed.ok);
  const loaded = parsed.data.tasks[0]!;
  assert.deepEqual(loaded.parkedSessions, thread(onCodex).parkedSessions);
  assert.deepEqual(loaded.handoff, {});
});
