import { SessionResourceMonitor, type ResourceMonitorOptions } from "./session-resource-monitor.mjs";
import { isSessionResourceMessage } from "../contracts/session-resources.js";
import type { ResourceStop } from "../domain/session-resources.js";
import { randomUUID } from "node:crypto";
import { isAgentSettingsReloadEvent, isAutomationRequest, isBackgroundEvent, isGoalEvent, isRunCommand, isRunEvent, isSubagentEvent, isWorkflowEvent, unreadableRequest, type AgentEvent, type AutomationFire, type AutomationRequest, type AutomationResponse, type BackgroundEvent, type RunCommand, type RunEvent, type StartRunCommand, type StartSubagentCommand, type SubagentEvent, type ThreadRoleCommand } from "../contracts/ipc.js";
import { errorMessage } from "../contracts/errors.js";
import { policyFor } from "../domain/agent-engine.js";
import { isThreadRequest } from "../contracts/thread-requests.js";
import type { ThreadRequest, ThreadResponse } from "../contracts/threads.js";
import { CLONE_ANSWER_MS } from "../contracts/project-port.js";
import { REMOTE_THREAD_READ_TIMEOUT_MS } from "../contracts/threads.js";
import type { Automation, AutomationRunStatus, TickKind } from "../domain/automation.js";
import type { AutomationScheduler } from "./automation/automation-scheduler.mjs" with { "resolution-mode": "import" };
import type { WorkspaceService } from "./workspace/workspace-service.mjs" with { "resolution-mode": "import" };
import type { AgentProcess, StartAgentProcess } from "./agent-process.js";
import { isTerminalStatus, RunLedger } from "./run-ledger.js";
import { automationFire, AUTOMATION_SETTLE_TIMEOUT, settledWithin } from "./run-routing.js";

/** What the agent process needs from main: the runtime it reports to, and the services a run resolves against. */
export type RunHost = {
  /** Hands the runtime what a run reported. */
  publish: (event: AgentEvent) => void;
  /** Hands the runtime a scheduled tick, or reports that nothing is there to take it. */
  fire: (fire: AutomationFire) => boolean;
  /** Hands the runtime a tool's question about threads, or reports that nothing is there to answer it. */
  ask: (request: ThreadRequest) => boolean;
  running: () => boolean;
  workspaces: () => WorkspaceService;
  scheduler: () => AutomationScheduler;
  computerUseForRun: typeof import("./computer-use-host.js").computerUseForRun;
  /** How the process itself is started, so what main does with it can be driven without one. */
  agent: StartAgentProcess;
  resourceJournal?: string;
  resourceMonitor?: (options: ResourceMonitorOptions) => SessionResourceMonitor;
};

export type RunBridge = {
  dispatchAutomation: (automation: Automation, tick: TickKind) => Promise<AutomationRunStatus>;
  /** A command from outside the process, read defensively before anything acts on it. */
  handleRunCommand: (payload: unknown) => void;
  /** A command the runtime built itself. */
  submit: (command: RunCommand) => void;
  acknowledgeAutomation: (runId: string, started: boolean) => void;
  answerThread: (response: ThreadResponse) => void;
  killAgent: () => void;
  clearPendingStarts: () => void;
};

/** A scheduled run is in flight from the moment the renderer is asked until its run reaches a terminal status. */
type AutomationDispatchState = {
  acknowledge?: (started: boolean) => void;
  settle?: (status: AutomationRunStatus) => void;
};

const MEMORY_STOPPED = "Stopped due to high memory usage.";
const AUTOMATION_ACK_TIMEOUT = 30_000;
/** Shorter than the agent's own wait, so a lost answer still comes back as a tool error. */
const THREAD_REQUEST_TIMEOUT = 8_000;
/** A wait answers when the thread it names settles, so the relay outlives the wait itself. */
const THREAD_WAIT_SLACK = 5_000;

/** Answers a message from the agent process, or declines it so the next reader is offered it. */
type AgentMessageRoute = (message: unknown) => boolean;

function reads<T>(guard: (value: unknown) => value is T, handle: (message: T) => void): AgentMessageRoute {
  return (message) => {
    if (!guard(message)) return false;
    handle(message);
    return true;
  };
}

function idsFor(index: Map<string, Set<string>>, taskId: string) {
  let ids = index.get(taskId);
  if (!ids) index.set(taskId, ids = new Set());
  return ids;
}

/**
 * A subagent the app runs. `posting` settles once all it was sent has reached the agent process, and
 * `unsent` counts what has yet to, which brings it back to work if it ends first.
 */
type HostedSubagent = { taskId: string; stage: "starting" | "running" | "ended"; posting: Promise<void>; unsent: number };

/** Main's side of one agent process: the runs on its books, and everything they exchange. */
class AgentRunHost {
  private agent: AgentProcess | null = null;
  private readonly ledger = new RunLedger();
  /** Threads the agent process last reported background work for, so its death can take that work off the panel. */
  private readonly backgroundThreads = new Set<string>();
  /** Session-scoped Codex children, and the subset whose turns an agent-process death would cut short. */
  private readonly sessionSubagents = new Map<string, Set<string>>();
  private readonly liveSubagents = new Map<string, Set<string>>();
  /** The subagents the app runs itself, and the thread each works for. Kept once it ends, so a late word of it is dropped. */
  private readonly hostedSubagents = new Map<string, HostedSubagent>();
  private readonly automationDispatches = new Map<string, AutomationDispatchState>();
  private readonly threadRequests = new Map<string, { taskId: string; timer: ReturnType<typeof setTimeout> }>();
  private settingsReloadPending = false;
  /**
   * A role a thread took while a start of its own was still being resolved. The session the role is
   * measured against is the one that start runs on, so it is said once the start has gone ahead.
   */
  private readonly heldRoles = new Map<string, ThreadRoleCommand>();

  private readonly routes: AgentMessageRoute[] = [
    reads(isAgentSettingsReloadEvent, (event) => {
      this.settingsReloadPending = event.status === "pending";
      this.send(event);
    }),
    reads(isRunEvent, (event) => this.publishRun(event)),
    /** No run to gate them: workflows, background work, and child agents can all outlive a parent turn. */
    reads(isWorkflowEvent, (event) => this.send(event)),
    reads(isBackgroundEvent, (event) => this.publishBackground(event)),
    reads(isSubagentEvent, (event) => this.publishSubagent(event)),
    reads(isGoalEvent, (event) => this.send(event)),
    reads(isAutomationRequest, (request) => void this.answerAutomation(request)),
    reads(isThreadRequest, (request) => this.relayThread(request)),
  ];

  private readonly resourceStops = new Map<string, string>();
  private readonly resources: SessionResourceMonitor;
  constructor(private readonly host: RunHost) {
    this.resources = (host.resourceMonitor ?? ((options) => new SessionResourceMonitor(options)))({
      journal: host.resourceJournal,
      release: (taskId, sessionId) => this.agent?.post({ type: "terminate-session", taskId, sessionId, idleOnly: true }),
      stop: (taskId, sessionId, stop) => this.stopForMemory(taskId, sessionId, stop),
      changed: (taskId, stop) => { if (this.resourceStops.get(taskId)?.endsWith(`:${stop.at}`)) this.send({ type: "resource.stopped", taskId, stop }); },
    });
  }

  private stopForMemory(taskId: string, sessionId: string, stop: ResourceStop) {
    /** A subagent the app runs holds a session of its own, so it alone goes and its thread works on. */
    if (this.hostedSubagents.has(taskId)) {
      this.endSubagent(taskId, "failed", MEMORY_STOPPED);
      this.agent?.post({ type: "terminate-session", taskId, sessionId });
      return;
    }
    this.resourceStops.set(taskId, `${sessionId}:${stop.at}`);
    this.send({ type: "resource.stopped", taskId, stop });
    for (const event of this.ledger.failuresFor(MEMORY_STOPPED)) {
      if (event.taskId === taskId && event.type === "run.status") this.publishRun({ ...event, status: "cancelled" });
    }
    for (const [id, subagent] of this.hostedSubagents) if (subagent.taskId === taskId && subagent.stage !== "ended") {
      this.endSubagent(id, "stopped", MEMORY_STOPPED);
      this.agent?.post({ type: "stop-process", taskId, processId: id });
    }
    this.ledger.cancelStarts(taskId);
    for (const [id, pending] of this.threadRequests) if (pending.taskId === taskId) {
      clearTimeout(pending.timer);
      this.threadRequests.delete(id);
      this.agent?.post({ type: "thread.response", requestId: id, ok: false, message: "This session was stopped for high memory usage." });
    }
    this.agent?.post({ type: "terminate-session", taskId, sessionId });
  }

  private send(event: AgentEvent) {
    this.host.publish(event);
  }

  private publishRun(event: RunEvent) {
    if (!isRunEvent(event) || !this.ledger.accept(event)) return;
    this.send(event);
    if (event.type === "run.status" && isTerminalStatus(event.status)) this.automationDispatches.get(event.runId)?.settle?.(event.status);
  }

  /** Kept apart from the run gate: what the set says outlives whichever run started the work. */
  private publishBackground(event: BackgroundEvent) {
    if (event.processes.length) this.backgroundThreads.add(event.taskId);
    else this.backgroundThreads.delete(event.taskId);
    this.send(event);
  }

  /** Kept outside the run gate because a Codex child thread may work between parent turns. */
  private publishSubagent(event: SubagentEvent) {
    const hosted = this.hostedSubagents.get(event.id);
    /** One that ended says nothing more until it is back at a message that reached it as it did. */
    if (hosted?.stage === "ended") {
      if (event.type !== "subagent.status" || event.status !== "working") return;
      hosted.stage = "running";
    }
    if (hosted && event.type === "subagent.finished") hosted.stage = hosted.unsent && event.status !== "stopped" ? "starting" : "ended";
    if (event.type === "subagent.started" && event.sessionScoped) {
      idsFor(this.sessionSubagents, event.taskId).add(event.id);
      idsFor(this.liveSubagents, event.taskId).add(event.id);
    } else if (event.type === "subagent.status" && this.sessionSubagents.get(event.taskId)?.has(event.id)) {
      if (event.status === "working") idsFor(this.liveSubagents, event.taskId).add(event.id);
      else this.liveSubagents.get(event.taskId)?.delete(event.id);
    } else if (event.type === "subagent.finished") {
      this.liveSubagents.get(event.taskId)?.delete(event.id);
    }
    this.send(event);
  }

  /** Ends a subagent the app runs, whatever its process goes on to say. */
  private endSubagent(id: string, status: "failed" | "stopped", summary: string) {
    const hosted = this.hostedSubagents.get(id);
    if (hosted) this.publishSubagent({ type: "subagent.finished", taskId: hosted.taskId, id, status, summary });
  }

  /** A subagent runs under the mode of the run that asked for it, which a tick may hold lower than its thread's. */
  private dispatchSubagent(command: StartSubagentCommand) {
    const { subagentId: id, taskId } = command;
    const held = this.hostedSubagents.get(id);
    if (held && !command.followUp) return;
    const hosted: HostedSubagent = held && held.stage !== "ended" ? held : { taskId, stage: "starting", posting: Promise.resolve(), unsent: 0 };
    this.hostedSubagents.set(id, hosted);
    idsFor(this.sessionSubagents, taskId).add(id);
    idsFor(this.liveSubagents, taskId).add(id);
    const ceiling = this.ledger.session(taskId)?.policy;
    const before = hosted.posting;
    hosted.unsent += 1;
    hosted.posting = this.postSubagent(hosted, { ...command, ...(ceiling ? { policy: policyFor(command.engine, ceiling) } : {}) }, before);
  }

  private async postSubagent(hosted: HostedSubagent, command: StartSubagentCommand, before: Promise<void>) {
    const { subagentId: id, taskId } = command;
    try {
      const [internal] = await Promise.all([this.resolveStart(command), before]).finally(() => { hosted.unsent -= 1; });
      /** Stopped, or cut off with the agent process, while its checkout was being found. */
      if (hosted.stage === "ended" || this.hostedSubagents.get(id) !== hosted) return;
      this.connect();
      if (!this.agent) throw new Error("Agent process is unavailable.");
      this.agent.post(internal);
      hosted.stage = "running";
    } catch (error) {
      if (hosted.stage === "ended" || this.hostedSubagents.get(id) !== hosted) return;
      if (hosted.stage === "running") this.postCommand({ type: "stop-process", taskId, processId: id });
      this.endSubagent(id, "failed", errorMessage(error));
    }
  }

  /** Hands the tick to the runtime, which owns the transcript, then waits for that run to settle. */
  async dispatchAutomation(automation: Automation, tick: TickKind): Promise<AutomationRunStatus> {
    const runId = randomUUID();
    const dispatch: AutomationDispatchState = {};
    this.automationDispatches.set(runId, dispatch);
    try {
      const fire = automationFire(automation, runId, tick);
      // Armed before the tick leaves main so a run that settles immediately still reports back.
      const settled = new Promise<AutomationRunStatus>((resolve) => { dispatch.settle = resolve; });
      const started = await new Promise<boolean>((resolve) => {
        dispatch.acknowledge = resolve;
        setTimeout(() => resolve(false), AUTOMATION_ACK_TIMEOUT).unref?.();
        if (!this.host.fire(fire)) resolve(false);
      });
      return started ? await settledWithin(settled, AUTOMATION_SETTLE_TIMEOUT) : "skipped";
    } finally {
      this.automationDispatches.delete(runId);
    }
  }

  acknowledgeAutomation(runId: string, started: boolean) {
    this.automationDispatches.get(runId)?.acknowledge?.(started);
  }

  private async answerAutomation(request: AutomationRequest) {
    let response: AutomationResponse;
    try {
      const scheduler = this.host.scheduler();
      const authority = () => {
        const session = this.ledger.session(request.taskId);
        const state = "runId" in request ? this.ledger.state(request.taskId, request.runId) : undefined;
        if (!state || state.terminal || !session || !("runId" in request) || session.runId !== request.runId) {
          throw new Error("This run is no longer authorized to change the task's automation.");
        }
        return session.policy;
      };
      const result = await (request.op === "read"
        ? scheduler.forThread(request.taskId)
        : request.op === "list"
          ? scheduler.list()
          : request.op === "save"
            ? scheduler.save({ ...request.draft, taskId: request.taskId }, authority)
            : request.op === "update"
              ? scheduler.update(request.taskId, request.patch, authority)
              : scheduler.remove(request.taskId));
      response = { type: "automation.response", requestId: request.requestId, ok: true, result };
    } catch (error) {
      response = { type: "automation.response", requestId: request.requestId, ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    this.agent?.post(response);
  }

  /** The runtime owns workspace state, so thread requests are relayed to it rather than answered here. */
  private relayThread(request: ThreadRequest) {
    const patience = request.op === "wait"
      ? request.timeoutMs + THREAD_WAIT_SLACK
      : request.op === "command" && request.command.type === "project.add" && request.command.clone !== undefined
        ? CLONE_ANSWER_MS + THREAD_WAIT_SLACK
      : request.op === "browser" && (request.read.op === "snapshot" || request.read.op === "screenshot" || request.read.op === "wait")
        ? request.read.timeoutMs + THREAD_WAIT_SLACK
        : (request.op === "read" && request.computer !== "this") || (request.op === "list" && request.computer && request.computer !== "this")
          /** A named thread may live on a paired computer, which only the workspace knows. */
          || (request.op === "command" && !request.command.type.startsWith("browser.") && request.command.type !== "worktree.delete")
          ? REMOTE_THREAD_READ_TIMEOUT_MS
          : THREAD_REQUEST_TIMEOUT;
    const timer = setTimeout(() => {
      this.threadRequests.delete(request.requestId);
      this.agent?.post({ type: "thread.response", requestId: request.requestId, ok: false, message: `AI Coding Tool did not answer the thread "${request.op}" request within ${patience}ms.` });
    }, patience);
    timer.unref?.();
    this.threadRequests.set(request.requestId, { taskId: request.taskId, timer });
    if (this.host.ask(request)) return;
    clearTimeout(timer);
    this.threadRequests.delete(request.requestId);
    this.agent?.post({ type: "thread.response", requestId: request.requestId, ok: false, message: "AI Coding Tool is not running its workspace." });
  }

  answerThread(response: ThreadResponse) {
    const pending = this.threadRequests.get(response.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.threadRequests.delete(response.requestId);
    this.agent?.post(response);
  }

  private emitSyntheticTerminal(command: StartRunCommand, status: "failed" | "cancelled", message: string) {
    const state = this.ledger.reopen(command.taskId, command.runId);
    if (state.lastSequence === 0) this.publishRun({ type: "run.started", taskId: command.taskId, runId: command.runId, sequence: 1 });
    this.publishRun({ type: "run.status", taskId: command.taskId, runId: command.runId, sequence: state.lastSequence + 1, status, message });
  }

  private connect() {
    if (this.agent) return;
    this.agent = this.host.agent({
      message: (message) => this.receive(message),
      exit: (code) => this.disconnect(code),
    });
  }

  private receive(message: unknown) {
    if (isSessionResourceMessage(message)) { this.resources.receive(message); return; }
    if (message && typeof message === "object" && "taskId" in message && this.resourceStops.has(String(message.taskId))) {
      const refusal = unreadableRequest(message);
      if (refusal) this.agent?.post(refusal);
      return;
    }
    if (this.routes.some((route) => route(message))) return;
    /** A request no guard could read is answered rather than dropped: a dropped one hangs the tool call. */
    const refusal = unreadableRequest(message);
    if (refusal) this.agent?.post(refusal);
  }

  private disconnect(code: number | null) {
    this.resources.releaseAll();
    this.agent = null;
    this.ledger.forgetSessions();
    /** The sessions went with the process, so no role is left to retire one for. */
    this.heldRoles.clear();
    if (this.settingsReloadPending) {
      this.settingsReloadPending = false;
      this.send({ type: "engine.settings-reload-status", status: "failed", message: "Agent process exited while reloading settings. Try again." });
    }
    if (this.host.running()) {
      this.ledger.clearStarts();
      const message = `Agent process exited${code === null ? "" : ` with code ${code}`}.`;
      for (const event of this.ledger.failuresFor(message)) this.publishRun(event);
      /** The processes died with it, and no session is left to say so. */
      for (const taskId of this.backgroundThreads) this.send({ type: "background.changed", taskId, processes: [] });
      this.backgroundThreads.clear();
      for (const [taskId, ids] of this.liveSubagents) {
        for (const id of [...ids]) this.publishSubagent({ type: "subagent.finished", taskId, id, status: "stopped", summary: "The agent process stopped before this subagent finished." });
      }
    }
    this.sessionSubagents.clear();
    this.liveSubagents.clear();
    this.hostedSubagents.clear();
  }

  killAgent() {
    this.resources.releaseAll();
    this.agent?.kill();
  }

  clearPendingStarts() {
    this.ledger.clearStarts();
  }

  private async resolveStart<Start extends StartRunCommand | StartSubagentCommand>(command: Start) {
    const [resolution, computerUse, projectRoot] = await Promise.all([
      command.workspaceId === undefined ? this.host.workspaces().getProjectless() : this.host.workspaces().resolve(command.workspaceId),
      /** Off in settings never reaches the driver, so no permission is asked for and no host is started. */
      command.computerUseTools === false ? Promise.resolve({ status: "unavailable" as const, message: "Computer use is turned off in Settings." })
        : this.host.computerUseForRun(),
      command.type === "start" && command.projectWorkspaceId !== undefined ? this.projectRoot(command.projectWorkspaceId) : undefined,
    ]);
    if (resolution.status !== "available") throw new Error(`Workspace is unavailable (${resolution.reason}).`);
    return {
      ...command,
      workspaceRoot: resolution.workspace.root,
      projectless: resolution.workspace.kind === "projectless",
      computerUse,
      ...(projectRoot && projectRoot !== resolution.workspace.root ? { projectRoot } : {}),
    };
  }

  /** A project's own checkout, while it is one; a checkout that is gone has nothing left to keep a run out of. */
  private async projectRoot(workspaceId: string) {
    const resolution = await this.host.workspaces().resolve(workspaceId).catch(() => undefined);
    return resolution?.status === "available" && resolution.workspace.kind === "project" ? resolution.workspace.root : undefined;
  }

  private postCommand(command: Exclude<RunCommand, StartRunCommand | StartSubagentCommand>) {
    try {
      if (command.type === "reload-settings") this.settingsReloadPending = true;
      this.connect();
      if (!this.agent) throw new Error("Agent process is unavailable.");
      this.agent.post(command);
    } catch (error) {
      if (command.type === "reload-settings") {
        this.settingsReloadPending = false;
        this.send({ type: "engine.settings-reload-status", status: "failed", message: error instanceof Error ? error.message : String(error) });
        return;
      }
      /** A stop, a label, an archive or a role belongs to no run, so a failure to send it has no run to report against. */
      if (command.type === "memory-protection" || command.type === "stop-process" || command.type === "label" || command.type === "archive" || command.type === "role") return;
      const state = this.ledger.state(command.taskId, command.runId);
      if (!state || state.terminal) return;
      const sequence = state.lastSequence + 1;
      /** A stop that cannot reach the agent process still leaves the run stopped, as the user asked. */
      if (command.type === "cancel") return this.publishRun({ type: "run.status", taskId: command.taskId, runId: command.runId, sequence, status: "cancelled" });
      const message = error instanceof Error ? error.message : String(error);
      this.publishRun({ type: "run.status", taskId: command.taskId, runId: command.runId, sequence, status: "failed", message });
    }
  }

  private async dispatchStart(command: StartRunCommand) {
    this.ledger.beginStart(command);
    try {
      await this.resources.beforeStart(command.taskId);
      const internal = await this.resolveStart(command);
      if (!this.ledger.takeStart(command.taskId, command.runId)) return;
      this.connect();
      this.agent?.post(internal);
    } catch (error) {
      this.ledger.takeStart(command.taskId, command.runId);
      this.emitSyntheticTerminal(command, "failed", error instanceof Error ? error.message : String(error));
    } finally {
      this.sayRole(command.taskId);
    }
  }

  /** Says a thread's role once no start of its own is still being resolved. Without an agent process there is no session to retire. */
  private sayRole(taskId: string, role = this.heldRoles.get(taskId)) {
    if (!role) return;
    if (this.ledger.startsFor(taskId)) {
      this.heldRoles.set(taskId, role);
      return;
    }
    this.heldRoles.delete(taskId);
    if (this.agent) this.postCommand(role);
  }

  handleRunCommand(payload: unknown) {
    if (!isRunCommand(payload)) return;
    this.submit(payload);
  }

  submit(payload: RunCommand) {
    if (!this.host.running()) return;
    if (payload.type === "memory-protection") { this.resources.setEnabled(payload.enabled); return; }
    if (payload.type === "reload-settings") {
      if (!this.agent) return this.send({ type: "engine.settings-reload-status", status: "reloaded" });
      return this.postCommand(payload);
    }
    if (payload.type === "start") {
      if (payload.memoryProtection !== undefined) this.resources.setEnabled(payload.memoryProtection);
      this.resourceStops.delete(payload.taskId);
      if (this.ledger.knows(payload.taskId, payload.runId)) return;
      for (const superseded of this.ledger.supersedeStarts(payload.taskId, payload.runId)) {
        this.emitSyntheticTerminal(superseded, "cancelled", "The run was superseded before it started.");
      }
      void this.dispatchStart(payload);
      return;
    }
    if (payload.type === "start-subagent") return this.dispatchSubagent(payload);
    /** One stopped before it reached the agent process never does. */
    if (payload.type === "stop-process" && this.hostedSubagents.get(payload.processId)?.stage === "starting") return this.endSubagent(payload.processId, "stopped", "");
    /** A stop or a label names the thread's session, which outlives its runs, so no run has to be live. */
    if (payload.type === "label") {
      this.ledger.retitleStarts(payload.taskId, payload.title);
      return this.postCommand(payload);
    }
    if (payload.type === "stop-process" || payload.type === "archive") return this.postCommand(payload);
    if (payload.type === "role") return this.sayRole(payload.taskId, payload);
    const pending = this.ledger.pendingStart(payload.taskId, payload.runId);
    if (pending && payload.type === "cancel") {
      this.ledger.takeStart(payload.taskId, payload.runId);
      this.emitSyntheticTerminal(pending, "cancelled", "The run was cancelled before it started.");
      return;
    }
    const state = this.ledger.state(payload.taskId, payload.runId);
    if (!state || state.terminal) return;
    this.postCommand(payload);
  }
}

export function startRunHost(host: RunHost): RunBridge {
  const runs = new AgentRunHost(host);
  return {
    dispatchAutomation: (automation, tick) => runs.dispatchAutomation(automation, tick),
    handleRunCommand: (payload) => runs.handleRunCommand(payload),
    submit: (command) => runs.submit(command),
    acknowledgeAutomation: (runId, started) => runs.acknowledgeAutomation(runId, started),
    answerThread: (response) => runs.answerThread(response),
    killAgent: () => runs.killAgent(),
    clearPendingStarts: () => runs.clearPendingStarts(),
  };
}
