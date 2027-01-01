import { isQuestionRequest, type QuestionAnswers, type QuestionRequest } from "../../domain/agent-question.js";
import { randomUUID } from "node:crypto";
import type { AgentEvent, BackgroundReport, GoalReport, InternalStartRunCommand, RunEvent, WorkflowReport } from "../../contracts/ipc.js";
import { capabilitiesFor } from "../../domain/agent-engine.js";
import { toolLabel } from "../../domain/tool-call.js";
import type { Continuation, SubagentReport, ToolIntent } from "../../domain/run.js";
import type { AgentProvider, AgentTurn, ProviderEvent, ToolDecision } from "./agent-provider.mjs";
import type { AutomationBridge, FindingBridge } from "../tools/automation.mjs";
import type { BrowserBridge } from "../tools/browser.mjs";
import type { CoordinationBridge } from "../tools/coordination.mjs";
import type { SimulatorBridge } from "../tools/simulator.mjs";
import type { TerminalBridge } from "../tools/terminal.mjs";
import type { SubagentBridge } from "../tools/subagents.mjs";
import type { ThreadBridge } from "../tools/threads.mjs";
import { SteerChannel } from "./steer-channel.mjs";
import type { UsageLimit } from "../../domain/usage-limit.js";
import type { CoordinationRole } from "../../domain/coordination.js";

/** An approval nobody answered before the run it was shown in gave way. */
const OUTLIVED = Symbol("outlived");

type PendingApproval = {
  settled: boolean;
  resolve: (decision: ToolDecision | typeof OUTLIVED) => void;
  intent: ToolIntent;
  /** The subagent asking, whose question outlives the run it is shown in. */
  subagent?: string;
  /** Only an unattended run has one: the deadline after which the question is answered for it. */
  deadline?: ReturnType<typeof setTimeout>;
};

type PendingQuestions = {
  request: QuestionRequest;
  answers: QuestionAnswers;
  /** The questions the user declined, which settle without an answer. */
  dismissed: Set<string>;
  close: (answers: QuestionAnswers | null) => void;
};

type ActiveRun = {
  taskId: string;
  runId: string;
  workspaceRoot: string;
  projectless: boolean;
  abortController: AbortController;
  steering: SteerChannel;
  sequence: number;
  terminal: boolean;
  /** Started by the scheduler with nobody present, until somebody steers into it. */
  unattended: boolean;
  /** Opened only to put a subagent's question to the user, so it ends with the last answer. */
  asksOnly?: true;
  approvals: Map<string, PendingApproval>;
  questions: Map<string, PendingQuestions>;
  /** Newest streamed tail, held back until the throttle window opens. */
  pendingTail?: { messageId: string; text: string };
  tailTimer?: ReturnType<typeof setTimeout>;
};

export type CoordinatorOptions = {
  isWritePathInside?: (root: string, candidate: string) => boolean | Promise<boolean>;
  automations?: (taskId: string, currentRunId: () => string) => AutomationBridge;
  findings?: (taskId: string) => FindingBridge;
  threads?: (taskId: string) => ThreadBridge;
  subagents?: (taskId: string) => SubagentBridge;
  coordination?: (taskId: string) => CoordinationBridge;
  browser?: (taskId: string) => BrowserBridge;
  simulator?: (taskId: string) => SimulatorBridge;
  terminal?: (taskId: string) => TerminalBridge;
  tailIntervalMs?: number;
  unattendedApprovalMs?: number;
  /** Set for the coordinator whose every run is a subagent's. */
  runsSubagents?: true;
  reaskMs?: number;
};

/** Where a thread works, for a run opened on it when no command names one. */
export type RunPlace = Pick<ActiveRun, "taskId" | "workspaceRoot" | "projectless">;

/** Tails arrive per token; this is often enough to read as typing without flooding the renderer. */
const DEFAULT_TAIL_INTERVAL_MS = 40;

/** Long enough that a person who is around still decides; short enough that the next tick is not lost. */
const DEFAULT_UNATTENDED_APPROVAL_MS = 10 * 60_000;

/** Long enough for the thread's next run to begin, so a question left by the last one joins it rather than opening a run of its own. */
const DEFAULT_REASK_MS = 1_500;

const UNATTENDED_DENIAL = "Nobody is watching this scheduled run, so this action was denied rather than left waiting. Take a route that needs no approval, or stop and report what you could not do.";

type RunEventPayload = RunEvent extends infer Event
  ? Event extends unknown
    ? Omit<Event, "taskId" | "runId" | "sequence">
    : never
  : never;

export class RunCoordinator {
  /** One live run per thread; different threads run concurrently. */
  private readonly runs = new Map<string, ActiveRun>();

  constructor(
    private readonly provider: AgentProvider,
    private readonly emit: (event: AgentEvent) => void,
    private readonly options: CoordinatorOptions = {},
  ) {}

  start(command: InternalStartRunCommand) {
    const previous = this.runs.get(command.taskId);
    if (previous) this.cancelActive(previous, true);
    const active: ActiveRun = {
      taskId: command.taskId,
      runId: command.runId,
      workspaceRoot: command.workspaceRoot,
      projectless: Boolean(command.projectless),
      abortController: new AbortController(),
      steering: new SteerChannel(),
      sequence: 0,
      terminal: false,
      unattended: command.unattended === true,
      approvals: new Map(),
      questions: new Map(),
    };
    this.runs.set(command.taskId, active);
    this.publish(active, { type: "run.started" });
    this.publish(active, { type: "run.status", status: "running" });
    void this.execute(active, command);
  }

  /** Only the run the message was queued against can take it; anything else leaves it for the next run. */
  steer(taskId: string, runId: string, messageId: string, prompt: string, ownWork = false) {
    const active = this.runs.get(taskId);
    if (!active || active.runId !== runId || active.terminal) return false;
    /** Somebody is here after all, so the run's questions go back to waiting for them, unless it is only the run's own subagent coming back. */
    if (!ownWork) active.unattended = false;
    return active.steering.push({ messageId, prompt, ...(ownWork ? { waits: true as const } : {}) });
  }

  cancel(taskId: string, runId: string) {
    const active = this.runs.get(taskId);
    if (!active || active.runId !== runId) return false;
    this.cancelActive(active);
    return true;
  }

  /**
   * Kills one background process of the thread's session. It is addressed to the session rather than
   * to a run, because a workflow outlives the run that started it and still has to be stoppable.
   */
  stopProcess(taskId: string, processId: string) {
    return this.provider.stopProcess(taskId, processId);
  }

  /** The thread runs as something else now, so a session built for what it was, and holding its tools, goes. */
  retireOutOfRole(taskId: string, role: CoordinationRole | undefined) {
    this.provider.retireOutOfRole(taskId, role);
  }

  labelThread(taskId: string, title: string) {
    return this.provider.labelThread(taskId, title);
  }

  archiveThread(taskId: string, continuation: Continuation | undefined, archived: boolean) {
    return this.provider.archiveThread(taskId, continuation, archived);
  }

  decideApproval(taskId: string, runId: string, approvalId: string, allow: boolean) {
    const active = this.runs.get(taskId);
    if (!active || active.runId !== runId || active.terminal) return false;
    const pending = active.approvals.get(approvalId);
    if (!pending) return false;
    /** Answering one is somebody being here, so the run's later questions wait for them too. */
    active.unattended = false;
    if (!this.settleApproval(active, approvalId, pending, allow ? "allow" : "deny")) return false;
    this.showApprovals(active);
    return true;
  }

  private async execute(active: ActiveRun, command: InternalStartRunCommand) {
    try {
      const result = await this.provider.execute({
        channel: command.channel,
        taskId: command.taskId,
        title: command.title,
        prompt: command.prompt,
        workspaceRoot: active.workspaceRoot,
        ...(command.projectRoot ? { projectRoot: command.projectRoot } : {}),
        projectless: active.projectless,
        computerUse: command.computerUse,
        policy: command.policy,
        engine: command.engine,
        model: command.model,
        effort: command.effort,
        ...(capabilitiesFor(command.engine).fastMode ? { fastMode: command.fastMode ?? false } : {}),
        operation: command.operation,
        ...(command.chromeBrowser ? { chromeBrowser: true as const } : {}),
        continuation: command.continuation,
        forkContinuation: command.forkContinuation,
        automations: this.options.automations?.(command.taskId, () => {
          const current = this.runs.get(command.taskId);
          if (!current || current.terminal || current.abortController.signal.aborted) throw new Error("This task has no active run to change its automation.");
          return current.runId;
        }),
        findings: this.options.findings?.(command.taskId),
        threads: this.options.threads?.(command.taskId),
        subagents: this.options.subagents?.(command.taskId),
        ...(this.options.runsSubagents ? { subagent: true as const } : {}),
        ...(command.coordinationRole ? { coordinationRole: command.coordinationRole, coordination: this.options.coordination?.(command.taskId) } : {}),
        browser: command.browserTools === false ? undefined : this.options.browser?.(command.taskId),
        simulator: command.simulatorTools === false ? undefined : this.options.simulator?.(command.taskId),
        terminal: this.options.terminal?.(command.taskId),
        steering: active.steering,
        abortController: active.abortController,
        authorize: (intent) => this.authorize(active, intent),
        askQuestion: (request, signal) => this.askQuestion(active, request, signal),
        emit: (event) => this.handleProviderEvent(active, event),
        reportWorkflow: (report) => this.reportWorkflow(active.taskId, report),
        reportBackground: (report) => this.reportBackground(active.taskId, report),
        reportSubagent: (report) => this.reportSubagent(active.taskId, report),
        reportGoal: (report) => this.reportGoal(active.taskId, report),
        beginAgentTurn: () => this.beginAgentTurn(active),
      });
      if (!this.isCurrent(active) || active.terminal) return;
      this.finish(active, result.status, result.message, result.limit);
    } catch (error) {
      if (!this.isCurrent(active) || active.terminal) return;
      this.finish(active, "failed", error instanceof Error ? error.message : String(error));
    }
  }

  private handleProviderEvent(active: ActiveRun, event: ProviderEvent) {
    if (!this.isCurrent(active) || active.terminal) return;
    if (event.type === "subagent.started" || event.type === "subagent.metadata" || event.type === "subagent.status" || event.type === "subagent.progress" || event.type === "subagent.activity" || event.type === "subagent.finished") {
      this.reportSubagent(active.taskId, event);
      return;
    }
    if (event.type === "assistant") {
      /** The committed block already contains whatever a waiting tail was holding. */
      if (!event.artifact) active.pendingTail = undefined;
      this.publish(active, { type: "assistant.delta", messageId: event.messageId, text: event.text, ...(event.append ? { append: true } : {}), ...(event.artifact ? { artifact: true } : {}) });
    }
    if (event.type === "assistant-tail") this.queueTail(active, event.messageId, event.text);
    if (event.type === "usage") this.publish(active, { type: "context.usage", tokens: event.tokens, limit: event.limit, model: event.model });
    if (event.type === "spend") this.publish(active, { type: "context.spent", tokens: event.tokens });
    if (event.type === "retry") this.publish(active, { type: "run.retrying", message: event.message, ...(event.attempt === undefined ? {} : { attempt: event.attempt }), ...(event.maxRetries === undefined ? {} : { maxRetries: event.maxRetries }) });
    if (event.type === "compaction-status") this.publish(active, { type: "context.compaction-status", compacting: event.compacting, ...(event.error === undefined ? {} : { error: event.error }) });
    if (event.type === "compaction") this.publish(active, { type: "context.compacted", trigger: event.trigger, preTokens: event.preTokens, ...(event.postTokens === undefined ? {} : { postTokens: event.postTokens }) });
    if (event.type === "tool") this.publish(active, { type: "tool.intent", intent: event.intent });
    if (event.type === "computer-use.setup-required") this.publish(active, event);
    if (event.type === "continuation") this.publish(active, { type: "continuation.updated", continuation: event.continuation });
    if (event.type === "continuation-lost") this.publish(active, { type: "continuation.lost" });
    if (event.type === "steered") this.publish(active, { type: "queued.delivered", messageId: event.messageId });
    if (event.type === "steer-failed") this.publish(active, { type: "queued.steer-failed", messageId: event.messageId, message: event.message });
  }

  /** A workflow answers to the thread rather than to a run, so nothing about a run's state holds it back. */
  private reportWorkflow(taskId: string, report: WorkflowReport) {
    this.emit({ ...report, taskId });
  }

  /** A shell or a monitor outlives the run that started it, so its set answers to the thread too. */
  private reportBackground(taskId: string, report: BackgroundReport) {
    this.emit({ ...report, taskId });
  }

  /** A subagent answers to the thread even when the run that launched it is no longer current. */
  private reportSubagent(taskId: string, report: SubagentReport) {
    this.emit({ ...report, taskId });
  }

  private reportGoal(taskId: string, report: GoalReport) {
    this.emit({ ...report, taskId });
  }

  /**
   * Gives a turn the agent started itself somewhere to land. It is a run like any other, so what the
   * agent says is read where the thread's other turns are, and what it asks for is approved there too.
   */
  private beginAgentTurn(seed: RunPlace): AgentTurn | null {
    const current = this.runs.get(seed.taskId);
    /** A run that only asks for a subagent gives way, and what it asks is put again in the turn. */
    if (current?.asksOnly) this.finish(current, "succeeded");
    else if (current) return null;
    const active = this.openRun(seed);
    return {
      emit: (event) => this.handleProviderEvent(active, event),
      authorize: (intent) => this.authorize(active, intent),
      steering: active.steering,
      end: (result) => this.finish(active, result.status, result.message, result.limit),
    };
  }

  /** Opens a run nobody asked for, so what it says or asks lands on the thread. */
  private openRun(seed: RunPlace, asksOnly = false): ActiveRun {
    const active: ActiveRun = {
      taskId: seed.taskId,
      runId: randomUUID(),
      workspaceRoot: seed.workspaceRoot,
      projectless: seed.projectless,
      abortController: new AbortController(),
      steering: new SteerChannel(),
      sequence: 0,
      terminal: false,
      unattended: false,
      ...(asksOnly ? { asksOnly } : {}),
      approvals: new Map(),
      questions: new Map(),
    };
    this.runs.set(active.taskId, active);
    this.publish(active, { type: "run.started", agentInitiated: true, ...(asksOnly ? { asksOnly } : {}) });
    this.publish(active, { type: "run.status", status: "running" });
    return active;
  }

  /**
   * Puts a subagent's action to the user on the thread it works for: in the run that thread has going,
   * or in one opened only to ask. A question the run ends around is put again in the next, since the
   * subagent goes on working without it; one the user stopped the run on is denied with it.
   */
  async authorizeSubagent(place: RunPlace, subagent: string, intent: ToolIntent, signal: AbortSignal): Promise<ToolDecision> {
    for (;;) {
      if (signal.aborted) return "deny";
      const current = this.runs.get(place.taskId);
      const decision = await this.ask(current && !current.terminal ? current : this.openRun(place, true), intent, { subagent, signal });
      if (decision !== OUTLIVED) return decision;
      await new Promise((resolve) => setTimeout(resolve, this.options.reaskMs ?? DEFAULT_REASK_MS));
    }
  }

  private queueTail(active: ActiveRun, messageId: string, text: string) {
    active.pendingTail = { messageId, text };
    if (active.tailTimer) return;
    this.flushTail(active);
    active.tailTimer = setTimeout(() => {
      active.tailTimer = undefined;
      const pending = active.pendingTail;
      if (pending) this.queueTail(active, pending.messageId, pending.text);
    }, this.options.tailIntervalMs ?? DEFAULT_TAIL_INTERVAL_MS);
    active.tailTimer.unref?.();
  }

  private flushTail(active: ActiveRun) {
    const pending = active.pendingTail;
    if (!pending || active.terminal) return;
    active.pendingTail = undefined;
    this.publish(active, { type: "assistant.tail", messageId: pending.messageId, text: pending.text });
  }

  answerQuestion(taskId: string, runId: string, requestId: string, questionId: string, text: string) {
    const active = this.runs.get(taskId);
    if (!active || active.runId !== runId || active.terminal || !text.trim()) return false;
    const pending = this.openQuestion(active, requestId, questionId);
    if (!pending) return false;
    active.unattended = false;
    pending.answers[questionId] = text;
    this.publish(active, { type: "question.answered", requestId, questionId, text });
    this.settleQuestions(pending);
    return true;
  }

  dismissQuestion(taskId: string, runId: string, requestId: string, questionId: string) {
    const active = this.runs.get(taskId);
    if (!active || active.runId !== runId || active.terminal) return false;
    const pending = this.openQuestion(active, requestId, questionId);
    if (!pending) return false;
    active.unattended = false;
    pending.dismissed.add(questionId);
    if (!this.settleQuestions(pending)) this.publish(active, { type: "question.closed", requestId, questionId });
    return true;
  }

  /** The request a question belongs to, while that question is still waiting. */
  private openQuestion(active: ActiveRun, requestId: string, questionId: string) {
    const pending = active.questions.get(requestId);
    if (!pending || !pending.request.questions.some((question) => question.id === questionId)) return undefined;
    return Object.hasOwn(pending.answers, questionId) || pending.dismissed.has(questionId) ? undefined : pending;
  }

  /** Closes a request once none of its questions is waiting: on its answers, or on none if every one was dismissed. */
  private settleQuestions(pending: PendingQuestions) {
    if (!pending.request.questions.every((question) => Object.hasOwn(pending.answers, question.id) || pending.dismissed.has(question.id))) return false;
    pending.close(pending.dismissed.size === pending.request.questions.length ? null : pending.answers);
    return true;
  }

  private askQuestion(active: ActiveRun, request: QuestionRequest, signal?: AbortSignal): Promise<QuestionAnswers | null> {
    if (!this.isCurrent(active) || active.terminal || signal?.aborted || !isQuestionRequest(request)) return Promise.resolve(null);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const abort = () => pending.close(null);
      const pending: PendingQuestions = {
        request,
        answers: Object.create(null) as QuestionAnswers,
        dismissed: new Set(),
        close: (answers) => {
          if (!active.questions.delete(requestId)) return;
          clearTimeout(deadline);
          signal?.removeEventListener("abort", abort);
          this.publish(active, { type: "question.closed", requestId });
          resolve(answers);
        },
      };
      active.questions.set(requestId, pending);
      signal?.addEventListener("abort", abort, { once: true });
      if (active.unattended) {
        deadline = setTimeout(() => { if (active.unattended) pending.close(null); }, this.options.unattendedApprovalMs ?? DEFAULT_UNATTENDED_APPROVAL_MS);
        deadline.unref?.();
      }
      this.publish(active, { type: "question.requested", requestId, request });
    });
  }

  private async authorize(active: ActiveRun, intent: ToolIntent): Promise<ToolDecision> {
    if (!this.isCurrent(active) || active.terminal || active.abortController.signal.aborted) return "deny";
    if (intent.writePath && this.options.isWritePathInside) {
      if (!(await this.options.isWritePathInside(active.workspaceRoot, intent.writePath))) return "deny";
      if (!this.isCurrent(active) || active.terminal || active.abortController.signal.aborted) return "deny";
    }
    const decision = await this.ask(active, intent);
    return decision === OUTLIVED ? "deny" : decision;
  }

  private ask(active: ActiveRun, intent: ToolIntent, from?: { subagent: string; signal: AbortSignal }): Promise<ToolDecision | typeof OUTLIVED> {
    const approvalId = randomUUID();
    return new Promise((resolve) => {
      const pending: PendingApproval = { settled: false, resolve, intent, ...(from ? { subagent: from.subagent } : {}) };
      active.approvals.set(approvalId, pending);
      /**
       * Only a run the scheduler started answers for itself, and only while it stays unattended: a
       * question left standing would hold the thread busy and cost the automation every later tick.
       */
      if (active.unattended) {
        pending.deadline = setTimeout(() => {
          if (!active.unattended || !this.settleApproval(active, approvalId, pending, { deny: UNATTENDED_DENIAL })) return;
          this.showApprovals(active);
        }, this.options.unattendedApprovalMs ?? DEFAULT_UNATTENDED_APPROVAL_MS);
        pending.deadline.unref?.();
      }
      active.abortController.signal.addEventListener("abort", () => {
        this.settleApproval(active, approvalId, pending, "deny");
      }, { once: true });
      from?.signal.addEventListener("abort", () => {
        const shown = active.approvals.keys().next().value === approvalId;
        if (this.settleApproval(active, approvalId, pending, "deny") && shown) this.showApprovals(active);
      }, { once: true });
      if (active.approvals.size === 1) this.showApprovals(active);
    });
  }

  /**
   * A run shows one approval at a time, oldest first, and stays waiting until none is left; the
   * rest are announced as each one before them is answered.
   */
  private showApprovals(active: ActiveRun) {
    if (active.terminal || !this.isCurrent(active)) return;
    const next = active.approvals.entries().next();
    if (next.done) {
      if (active.asksOnly) return this.finish(active, "succeeded");
      this.publish(active, { type: "run.status", status: "running" });
      return;
    }
    const [approvalId, { intent, subagent }] = next.value;
    this.publish(active, {
      type: "approval.requested",
      approvalId,
      intent,
      title: `${toolLabel(intent.name)} needs approval`,
      description: subagent === undefined ? "Review this action before it runs." : `Asked by the subagent “${subagent}”.`,
    });
    this.publish(active, { type: "run.status", status: "awaiting-approval" });
  }

  private cancelActive(active: ActiveRun, superseded = false) {
    if (!active.terminal) this.finish(active, "cancelled", undefined, undefined, superseded);
    active.abortController.abort();
  }

  private finish(active: ActiveRun, status: "succeeded" | "failed" | "cancelled", message?: string, limit?: UsageLimit, superseded = false) {
    if (active.terminal) return;
    active.terminal = true;
    clearTimeout(active.tailTimer);
    active.tailTimer = undefined;
    active.pendingTail = undefined;
    active.steering.close();
    this.expireApprovals(active, status !== "cancelled" || superseded);
    for (const pending of active.questions.values()) pending.close(null);
    if (this.isCurrent(active)) {
      this.publish(active, { type: "run.status", status, message, ...(status === "failed" && limit ? { limit } : {}) });
      this.runs.delete(active.taskId);
    }
  }

  /** Answers one pending approval exactly once, and stops any deadline it was under. */
  private settleApproval(active: ActiveRun, approvalId: string, pending: PendingApproval, decision: ToolDecision | typeof OUTLIVED) {
    if (pending.settled) return false;
    pending.settled = true;
    clearTimeout(pending.deadline);
    active.approvals.delete(approvalId);
    pending.resolve(decision);
    return true;
  }

  private expireApprovals(active: ActiveRun, outlived: boolean) {
    for (const [approvalId, pending] of active.approvals) {
      this.settleApproval(active, approvalId, pending, outlived && pending.subagent !== undefined ? OUTLIVED : "deny");
      active.approvals.delete(approvalId);
    }
  }

  private isCurrent(active: ActiveRun) {
    return this.runs.get(active.taskId) === active;
  }

  private publish(active: ActiveRun, event: RunEventPayload) {
    if (!this.isCurrent(active)) return;
    this.emit({ ...event, taskId: active.taskId, runId: active.runId, sequence: ++active.sequence } as RunEvent);
  }
}
