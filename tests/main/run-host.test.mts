import assert from "node:assert/strict";
import { test } from "vitest";
import type { AgentEvent, AutomationFire, RunEvent, StartRunCommand, StartSubagentCommand } from "../../src/contracts/ipc.ts";
import type { Automation } from "../../src/domain/automation.ts";
import type { AgentMessage, StartAgentProcess } from "../../src/main/agent-process.ts";
import { startRunHost, type RunHost } from "../../src/main/run-host.ts";
import type { AutomationScheduler } from "../../src/main/automation/automation-scheduler.mts";
import type { WorkspaceService } from "../../src/main/workspace/workspace-service.mts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type FakeAgent = {
  posted: AgentMessage[];
  killed: boolean;
  /** Set to make every post throw, as a port that has gone away does. */
  unreachable?: boolean;
  /** What the worker says back, and how it dies. */
  say: (message: unknown) => void;
  exit: (code: number | null) => void;
};

/** Stands in for the utility process: the same port, driven from the test rather than by a fork. */
function agentProcesses() {
  const started: FakeAgent[] = [];
  const start: StartAgentProcess = (listener) => {
    const agent: FakeAgent = { posted: [], killed: false, say: (message) => listener.message(message), exit: (code) => listener.exit(code) };
    started.push(agent);
    return {
      post: (message) => {
        if (agent.unreachable) throw new Error("Agent process is unavailable.");
        agent.posted.push(message);
      },
      kill: () => { agent.killed = true; },
    };
  };
  return { started, start };
}

function harness(overrides: Partial<RunHost> = {}) {
  const sent: Array<{ channel: string; event: unknown }> = [];
  const agents = agentProcesses();
  const host: RunHost = {
    publish: (event) => { sent.push({ channel: "run:event", event }); },
    fire: (fire) => { sent.push({ channel: "automation:fire", event: fire }); return true; },
    ask: (request) => { sent.push({ channel: "thread:request", event: request }); return true; },
    running: () => true,
    workspaces: () => ({
      resolve: (id: string) => Promise.resolve(id === "workspace-1"
        ? { status: "available", workspace: { id, root: "/tmp/project", kind: "project" } }
        : id === "worktree-1"
          ? { status: "available", workspace: { id, root: "/worktrees/project-1", kind: "worktree" } }
          : { status: "unavailable", workspace: { id, root: "/tmp/gone", kind: "project" }, reason: "missing" }),
    }) as unknown as WorkspaceService,
    scheduler: () => ({}) as unknown as AutomationScheduler,
    computerUseForRun: () => Promise.resolve({ status: "unavailable" as const, message: "test" }),
    agent: agents.start,
    ...overrides,
  };
  const events = () => sent.flatMap((entry) => entry.channel === "run:event" ? [entry.event as AgentEvent] : []);
  const statuses = (runId: string) => events().flatMap((event) => event.type === "run.status" && "runId" in event && event.runId === runId ? [event.status] : []);
  return { agents, bridge: startRunHost(host), sent, events, statuses };
}

function startCommand(taskId: string, runId: string, overrides: Partial<StartRunCommand> = {}): StartRunCommand {
  return { type: "start", channel: "main", taskId, title: "Work", runId, prompt: "work", workspaceId: "workspace-1", policy: "confirm", engine: "claude", model: "opus", effort: "high", ...overrides };
}

test("a start reaches the agent process once its workspace resolves, carrying what the run needs", async () => {
  const { agents, bridge } = harness();

  bridge.handleRunCommand(startCommand("task-1", "run-1"));
  assert.equal(agents.started.length, 0, "nothing is forked while the workspace is still being resolved");
  await tick();

  const agent = agents.started[0];
  assert.ok(agent);
  assert.deepEqual(agent.posted, [{
    ...startCommand("task-1", "run-1"),
    workspaceRoot: "/tmp/project",
    projectless: false,
    computerUse: { status: "unavailable", message: "test" },
  }]);
});

test("a member's start carries where its project's checkout is, while that is a project checkout that is there", async () => {
  const { agents, bridge } = harness();
  const member = (runId: string, projectWorkspaceId: string) => startCommand(`task-${runId}`, runId, { workspaceId: "worktree-1", coordinationRole: "member", projectWorkspaceId });

  bridge.handleRunCommand(member("kept", "workspace-1"));
  bridge.handleRunCommand(member("gone", "workspace-gone"));
  bridge.handleRunCommand(member("worktree", "worktree-1"));
  await tick();

  const posted = agents.started[0]?.posted as Array<{ runId: string; workspaceRoot: string; projectRoot?: string }>;
  assert.deepEqual(posted.map(({ runId, workspaceRoot, projectRoot }) => [runId, workspaceRoot, projectRoot]), [
    ["kept", "/worktrees/project-1", "/tmp/project"],
    ["gone", "/worktrees/project-1", undefined],
    ["worktree", "/worktrees/project-1", undefined],
  ]);
});

test("a start dropped before it is dispatched never reaches an agent process", async () => {
  const { agents, bridge, statuses } = harness();

  bridge.handleRunCommand(startCommand("task-1", "run-cancelled"));
  bridge.handleRunCommand({ type: "cancel", taskId: "task-1", runId: "run-cancelled" });
  bridge.handleRunCommand(startCommand("task-2", "run-old"));
  bridge.handleRunCommand(startCommand("task-2", "run-new"));
  bridge.handleRunCommand(startCommand("task-3", "run-missing", { workspaceId: "workspace-gone" }));
  await tick();

  assert.deepEqual(statuses("run-cancelled"), ["cancelled"]);
  assert.deepEqual(statuses("run-old"), ["cancelled"], "a thread's older start is superseded by its newer one");
  assert.deepEqual(statuses("run-missing"), ["failed"]);
  assert.deepEqual(agents.started[0]?.posted.map((message) => "runId" in message && message.runId), ["run-new"]);
});

test("a role reaches the agent process behind a start of the thread's still resolving, and nowhere while no process runs", async () => {
  const { agents, bridge } = harness();
  bridge.handleRunCommand({ type: "role", taskId: "task-1", coordinationRole: "coordinator" });
  assert.equal(agents.started.length, 0, "no process holds a session to retire");

  bridge.handleRunCommand(startCommand("task-1", "run-1"));
  await tick();
  const agent = agents.started[0];
  assert.ok(agent);
  bridge.handleRunCommand(startCommand("task-1", "run-2"));
  bridge.handleRunCommand({ type: "role", taskId: "task-1", coordinationRole: "coordinator" });
  bridge.handleRunCommand({ type: "role", taskId: "task-2" });
  await tick();
  assert.deepEqual(agent.posted.map((message) => message.type === "start" ? `start:${message.runId}` : `${message.type}:${"taskId" in message ? message.taskId : ""}`), [
    "start:run-1",
    "role:task-2",
    "start:run-2",
    "role:task-1",
  ], "the start the window sent first builds the session the role is measured against");
});

test("only a run's next word reaches the renderer, and its terminal status is its last", async () => {
  const { agents, bridge, events } = harness();
  bridge.handleRunCommand(startCommand("task-1", "run-1"));
  await tick();
  const agent = agents.started[0];
  assert.ok(agent);

  const say = (event: RunEvent) => agent.say(event);
  say({ type: "run.started", taskId: "task-1", runId: "run-1", sequence: 1 });
  say({ type: "assistant.delta", taskId: "task-1", runId: "run-1", sequence: 3, messageId: "message-1", text: "hello" });
  say({ type: "assistant.delta", taskId: "task-1", runId: "run-1", sequence: 2, messageId: "message-1", text: "stale" });
  say({ type: "run.status", taskId: "task-1", runId: "run-1", sequence: 4, status: "succeeded" });
  say({ type: "assistant.delta", taskId: "task-1", runId: "run-1", sequence: 5, messageId: "message-1", text: "after the end" });
  say({ type: "run.started", taskId: "task-9", runId: "run-9", sequence: 1 });

  assert.deepEqual(events().map((event) => [event.type, "sequence" in event ? event.sequence : null]), [
    ["run.started", 1],
    ["assistant.delta", 3],
    ["run.status", 4],
    ["run.started", 1],
  ], "a run nobody asked for still opens its own books when the agent begins it");
});

test("an agent process exit fails its live runs and takes their work off the panel", async () => {
  const { agents, bridge, events, statuses } = harness();
  bridge.handleRunCommand(startCommand("task-1", "run-1"));
  await tick();
  const agent = agents.started[0];
  assert.ok(agent);

  agent.say({ type: "run.started", taskId: "task-1", runId: "run-1", sequence: 1 });
  agent.say({ type: "background.changed", taskId: "task-1", processes: [{ id: "bash-1", kind: "shell", description: "npm run dev" }] });
  agent.say({ type: "subagent.started", taskId: "task-1", id: "child-live", description: "Inspect", sessionScoped: true });
  agent.say({ type: "subagent.started", taskId: "task-1", id: "child-idle", description: "Review", sessionScoped: true });
  agent.say({ type: "subagent.status", taskId: "task-1", id: "child-idle", status: "idle" });
  agent.exit(9);

  assert.deepEqual(statuses("run-1"), ["failed"]);
  assert.equal(events().flatMap((event) => event.type === "run.status" && "message" in event ? [event.message] : []).at(-1), "Agent process exited with code 9.");
  assert.deepEqual(events().flatMap((event) => event.type === "background.changed" ? [event.processes.length] : []), [1, 0]);
  assert.deepEqual(events().flatMap((event) => event.type === "subagent.finished" ? [event.id] : []), ["child-live"], "only the child whose turn was live is settled by the crash");
});

test("a stop that cannot reach the agent process leaves the run stopped, and anything else fails it", async () => {
  const { agents, bridge, events, statuses } = harness();
  for (const runId of ["run-1", "run-2"]) {
    bridge.handleRunCommand(startCommand(`task-${runId}`, runId));
    await tick();
    agents.started[0]!.say({ type: "run.started", taskId: `task-${runId}`, runId, sequence: 1 });
  }
  agents.started[0]!.unreachable = true;
  bridge.handleRunCommand({ type: "cancel", taskId: "task-run-1", runId: "run-1" });
  bridge.handleRunCommand({ type: "steer", taskId: "task-run-2", runId: "run-2", messageId: "m1", prompt: "also" });
  assert.deepEqual(statuses("run-1"), ["cancelled"]);
  assert.deepEqual(statuses("run-2"), ["failed"]);
  assert.equal(events().flatMap((event) => event.type === "run.status" && "message" in event ? [event.message] : []).at(-1), "Agent process is unavailable.");
});

test("a scheduled tick waits for the run the renderer started, and skips one it never acknowledges", async () => {
  const { agents, bridge, sent } = harness();
  const automation: Automation = { id: "automation-1", taskId: "task-1", prompt: "check", schedule: "* * * * *", paused: false, createdAt: 0, updatedAt: 0, runCount: 3 };

  const skipped = bridge.dispatchAutomation(automation, { quiet: false, unattended: true });
  const firstFire = sent.filter((entry) => entry.channel === "automation:fire").at(-1)?.event as AutomationFire;
  bridge.acknowledgeAutomation(firstFire.runId, false);
  assert.equal(await skipped, "skipped");

  const settled = bridge.dispatchAutomation(automation, { quiet: false, unattended: true });
  const fire = sent.filter((entry) => entry.channel === "automation:fire").at(-1)?.event as AutomationFire;
  assert.equal(fire.runNumber, 4);
  bridge.acknowledgeAutomation(fire.runId, true);
  bridge.handleRunCommand(startCommand("task-1", fire.runId));
  await tick();
  const agent = agents.started[0];
  assert.ok(agent);
  agent.say({ type: "run.started", taskId: "task-1", runId: fire.runId, sequence: 1 });
  agent.say({ type: "run.status", taskId: "task-1", runId: fire.runId, sequence: 2, status: "succeeded" });

  assert.equal(await settled, "succeeded");
});

test("a request no guard can read is refused rather than dropped", async () => {
  const { agents, bridge } = harness();
  bridge.handleRunCommand(startCommand("task-1", "run-1"));
  await tick();
  const agent = agents.started[0];
  assert.ok(agent);

  agent.say({ type: "thread.request", requestId: "malformed", taskId: "task-1", op: "list", limit: -1 });
  agent.say({ type: "nonsense" });

  assert.deepEqual(agent.posted.slice(1), [{
    type: "thread.response",
    requestId: "malformed",
    ok: false,
    message: "AI Coding Tool could not read that request: one of its fields is not what the request allows.",
  }]);
  bridge.killAgent();
  assert.equal(agent.killed, true);
});

test("the host handles a real monitored stop, refuses pending requests and starts, gates late messages, then resumes after cleanup", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { SessionResourceMonitor, readProcessSamples } = await import("../../src/main/session-resource-monitor.mts");
  let now = 0;
  let monitor!: InstanceType<typeof SessionResourceMonitor>;
  let resolvePending!: (value: unknown) => void;
  const pendingWorkspace = new Promise(resolve => { resolvePending = resolve; });
  const healthy = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const hog = spawn(process.execPath, ["-e", "global.hold=Buffer.alloc(96*1024*1024,1);process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const h = harness({
    resourceMonitor: options => monitor = new SessionResourceMonitor({ ...options, read: readProcessSamples, now: () => now, memory: () => ({ total: 4 * 1024 ** 3, available: 0 }) }),
    workspaces: () => ({ resolve: (id: string) => id === "pending-workspace" ? pendingWorkspace : Promise.resolve({ status: "available", workspace: { id, root: "/tmp/project", kind: "project" } }) }) as unknown as WorkspaceService,
  });
  try {
    await once(hog, "message");
    h.bridge.submit(startCommand("a", "run-a"));
    h.bridge.submit(startCommand("b", "run-b"));
    await tick();
    const agent = h.agents.started[0]!;
    for (const taskId of ["a", "b"]) agent.say({ type: "run.started", taskId, runId: `run-${taskId}`, sequence: 1 });
    agent.say({ type: "thread.request", op: "list", taskId: "a", requestId: "pending-request" });
    h.bridge.submit(startCommand("a", "pending-run", { workspaceId: "pending-workspace" }));
    await tick();
    agent.say({ type: "session.process", taskId: "a", sessionId: "generation-a", pid: hog.pid! });
    agent.say({ type: "session.process", taskId: "b", sessionId: "generation-b", pid: healthy.pid! });
    await monitor.sample();
    assert.deepEqual(h.statuses("run-a"), ["cancelled"]);
    assert.deepEqual(h.statuses("pending-run"), ["cancelled"]);
    assert.deepEqual(h.statuses("run-b"), []);
    assert.ok(h.events().some(event => event.type === "resource.stopped" && event.taskId === "a" && event.stop.cleanup === "stopping"));
    assert.ok(agent.posted.some(command => command.type === "terminate-session" && command.sessionId === "generation-a"));
    assert.ok(agent.posted.some(command => command.type === "thread.response" && command.requestId === "pending-request" && !command.ok));
    const beforeLate = h.events().length;
    agent.say({ type: "assistant.delta", taskId: "a", runId: "run-a", sequence: 2, messageId: "late", text: "late output" });
    agent.say({ type: "background.changed", taskId: "a", processes: [{ id: "late", kind: "shell", description: "late" }] });
    assert.equal(h.events().length, beforeLate);
    resolvePending({ status: "available", workspace: { id: "pending-workspace", root: "/tmp/project", kind: "project" } });
    await tick();
    assert.equal(agent.posted.some(command => command.type === "start" && command.runId === "pending-run"), false);
    const exited = once(hog, "exit");
    now = 6000;
    await monitor.sample();
    await exited;
    await monitor.sample();
    assert.ok(h.events().some(event => event.type === "resource.stopped" && event.taskId === "a" && event.stop.cleanup === "complete"));
    assert.equal(healthy.signalCode, null);
    h.bridge.submit(startCommand("a", "resumed-run", { continuation: { provider: "claude", value: "saved-session" } }));
    await tick();
    assert.ok(agent.posted.some(command => command.type === "start" && command.runId === "resumed-run" && command.continuation?.value === "saved-session"));
  } finally {
    monitor.close();
    hog.kill("SIGKILL"); healthy.kill("SIGKILL");
    h.bridge.killAgent();
  }
});

const subagentCommand = (subagentId: string, overrides: Partial<StartSubagentCommand> = {}): StartSubagentCommand => ({
  type: "start-subagent", subagentId, taskId: "task-1", title: "Check", prompt: "check", workspaceId: "workspace-1", policy: "bypass", engine: "codex", model: "gpt-6.2-sol", effort: "high", ...overrides,
});

const endings = (events: AgentEvent[], id: string) => events.flatMap((event) => event.type === "subagent.finished" && event.id === id ? [event.status] : []);

test("a subagent runs with no more say than the run that asked for it", async () => {
  const { agents, bridge } = harness();
  bridge.handleRunCommand(startCommand("task-1", "run-1", { policy: "confirm" }));
  await tick();
  bridge.handleRunCommand(subagentCommand("s1"));
  await tick();
  assert.partialDeepStrictEqual(agents.started[0]!.posted.at(-1), { type: "start-subagent", subagentId: "s1", policy: "confirm", workspaceRoot: "/tmp/project" });
});

test("a subagent always ends: with its process, with its checkout, or stopped before it began, and only once", async () => {
  const { agents, bridge, events } = harness();
  bridge.handleRunCommand(subagentCommand("gone", { workspaceId: "nowhere" }));
  bridge.handleRunCommand(subagentCommand("early"));
  bridge.handleRunCommand({ type: "stop-process", taskId: "task-1", processId: "early" });
  bridge.handleRunCommand(subagentCommand("cut"));
  await tick();
  const agent = agents.started[0]!;
  assert.deepEqual(agent.posted.flatMap((message) => message.type === "start-subagent" ? [message.subagentId] : []), ["cut"]);
  agent.exit(1);
  await tick();
  assert.deepEqual(["gone", "early", "cut"].map((id) => endings(events(), id)), [["failed"], ["stopped"], ["stopped"]]);
});

test("a follow-up reaches a subagent that ended, and brings back one that ends as it is on its way", async () => {
  const { agents, bridge, events } = harness();
  const followUp = { messageId: "m1", totalTokens: 0, continuation: { provider: "codex", value: "session-1" } };
  const done = { type: "subagent.finished", taskId: "task-1", id: "s1", status: "completed", summary: "Done" };
  const back = { type: "subagent.status", taskId: "task-1", id: "s1", status: "working" };
  bridge.handleRunCommand(subagentCommand("s1"));
  await tick();
  const agent = agents.started[0]!;
  agent.say(done);
  bridge.handleRunCommand(subagentCommand("s1", { followUp }));
  await tick();
  agent.say(back);
  bridge.handleRunCommand(subagentCommand("s1", { followUp: { ...followUp, messageId: "m2" } }));
  agent.say(done);
  await tick();
  agent.say(back);
  agent.say(done);
  assert.deepEqual(agent.posted.flatMap((message) => message.type === "start-subagent" ? [message.followUp?.messageId] : []), [undefined, "m1", "m2"]);
  assert.deepEqual(endings(events(), "s1"), ["completed", "completed", "completed"]);
  agent.say(done);
  assert.equal(endings(events(), "s1").length, 3, "a late word of one that ended is dropped");
});
