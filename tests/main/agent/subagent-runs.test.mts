import assert from "node:assert/strict";
import { test } from "vitest";
import type { AgentEvent, InternalStartRunCommand, InternalStartSubagentCommand, SubagentEvent } from "../../../src/contracts/ipc.ts";
import type { AgentProvider, ProviderResult, ProviderRunInput, ToolDecision } from "../../../src/main/agent/agent-provider.mts";
import { RunCoordinator } from "../../../src/main/agent/run-coordinator.mts";
import { SubagentRuns } from "../../../src/main/agent/subagent-runs.mts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const write = { id: "w1", name: "Write", input: { file_path: "/tmp/project/a.txt" } } as never;
const place = { taskId: "t1", workspaceRoot: "/tmp/project", projectless: false };

class FakeProvider implements AgentProvider {
  runs: { input: ProviderRunInput; end: (result: ProviderResult) => void }[] = [];
  execute(input: ProviderRunInput): Promise<ProviderResult> {
    return new Promise((end) => this.runs.push({ input, end }));
  }
  stopProcess() { return false; }
  labelThread() { return false; }
  archiveThread() { return false; }
  retireOutOfRole() {}
}

const shared = {
  taskId: "t1", title: "Check", prompt: "check", workspaceId: "w", workspaceRoot: "/tmp/project", projectless: false,
  computerUse: { status: "unavailable" as const, message: "test" }, policy: "confirm" as const, engine: "claude" as const, model: "opus", effort: "high" as const,
};
const run = (runId: string): InternalStartRunCommand => ({ ...shared, type: "start", channel: "main", runId });
const command: InternalStartSubagentCommand = { ...shared, type: "start-subagent", subagentId: "s1" };

function subagents(authorize: () => Promise<ToolDecision> = () => Promise.resolve("allow")) {
  const provider = new FakeProvider();
  const events: SubagentEvent[] = [];
  const retired: string[] = [];
  const runs = new SubagentRuns(provider, (event) => events.push(event), { authorize, retire: (id) => { retired.push(id); return Promise.resolve(); } });
  return { provider, events, retired, runs, ending: () => events.find((event) => event.type === "subagent.finished") };
}

test("a subagent comes back with the last thing it said, and lets its session go", async () => {
  const { provider, events, retired, runs, ending } = subagents();
  runs.start(command);
  await tick();
  const { input, end } = provider.runs[0]!;
  assert.equal(input.subagent, true, "the engine knows it must not start more of them");
  await input.emit({ type: "assistant", messageId: "m1", text: "Looking", append: true });
  await input.emit({ type: "assistant", messageId: "m1", text: " now", append: true });
  await input.emit({ type: "assistant", messageId: "m2", text: "All good", append: true });
  end({ status: "succeeded" });
  await tick();
  assert.deepEqual(events.flatMap((event) => event.type === "subagent.activity" ? [event.text] : []), ["Looking now", "All good"]);
  assert.partialDeepStrictEqual(ending(), { taskId: "t1", id: "s1", status: "completed", summary: "All good" });
  assert.deepEqual(retired, ["s1"]);
});

test("stopping a subagent ends its run, and one that failed says why", async () => {
  const stopped = subagents();
  stopped.runs.start(command);
  await tick();
  assert.equal(stopped.runs.stop("s1"), true);
  assert.equal(stopped.provider.runs[0]!.input.abortController.signal.aborted, true);
  assert.partialDeepStrictEqual(stopped.ending(), { status: "stopped" });
  assert.equal(stopped.runs.stop("s1"), false, "nothing is left to stop");

  const failed = subagents();
  failed.runs.start(command);
  await tick();
  failed.provider.runs[0]!.end({ status: "failed", message: "Signed out" });
  await tick();
  assert.partialDeepStrictEqual(failed.ending(), { status: "failed", summary: "Signed out" });
});

test("what a subagent may not do unasked is the user's to decide", async () => {
  for (const decision of ["allow", "deny"] as const) {
    const { provider, runs } = subagents(() => Promise.resolve(decision));
    runs.start(command);
    await tick();
    assert.equal(await provider.runs[0]!.input.authorize(write), decision);
  }
});

/** The thread a subagent works for, as the app hears it. */
function thread() {
  const provider = new FakeProvider();
  const events: AgentEvent[] = [];
  const coordinator = new RunCoordinator(provider, (event) => events.push(event), { reaskMs: 0 });
  const asked = () => events.flatMap((event) => event.type === "approval.requested" ? [event] : []);
  const ask = (signal = new AbortController().signal) => coordinator.authorizeSubagent(place, "Check", write, signal);
  return { provider, events, coordinator, asked, ask };
}

test("a subagent's question outlives the run it was shown in, but not the user's stop", async () => {
  const { provider, coordinator, asked, ask } = thread();
  coordinator.start(run("r1"));
  await tick();
  const answer = ask();
  await tick();
  assert.equal(asked()[0]?.runId, "r1");
  provider.runs[0]!.end({ status: "succeeded" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = asked()[1]!;
  assert.notEqual(again.runId, "r1", "it is put again once the run is over");
  coordinator.decideApproval("t1", again.runId, again.approvalId, true);
  assert.equal(await answer, "allow");

  coordinator.start(run("r2"));
  await tick();
  const denied = ask();
  await tick();
  coordinator.cancel("t1", "r2");
  assert.equal(await denied, "deny");
});

test("with no run going, a run opens only to ask, and ends with the answer or with the subagent", async () => {
  const { events, coordinator, asked, ask } = thread();
  const answer = ask();
  const shown = asked()[0]!;
  assert.ok(events.some((event) => event.type === "run.started" && event.asksOnly && event.runId === shown.runId));
  coordinator.decideApproval("t1", shown.runId, shown.approvalId, true);
  assert.equal(await answer, "allow");
  const over = (runId: string) => events.some((event) => event.type === "run.status" && event.runId === runId && event.status === "succeeded");
  assert.ok(over(shown.runId));

  const gone = new AbortController();
  const dropped = ask(gone.signal);
  gone.abort();
  assert.equal(await dropped, "deny");
  assert.ok(over(asked()[1]!.runId), "a question nobody waits on leaves the screen");
});
