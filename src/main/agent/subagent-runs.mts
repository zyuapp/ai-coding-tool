import { randomUUID } from "node:crypto";
import type { AgentEvent, InternalStartSubagentCommand, RunEvent, SubagentEvent } from "../../contracts/ipc.js";
import type { Continuation, SubagentReport, ToolIntent } from "../../domain/run.js";
import { toolLabel } from "../../domain/tool-call.js";
import type { AgentProvider, ToolDecision } from "./agent-provider.mjs";
import { RunCoordinator, type CoordinatorOptions, type RunPlace } from "./run-coordinator.mjs";

/** The app's tools a subagent reaches, each bound to the thread it works for. */
type SubagentTools = Pick<CoordinatorOptions, "browser" | "simulator" | "terminal">;

type SubagentRunsOptions = SubagentTools & Pick<CoordinatorOptions, "isWritePathInside"> & {
  /** Puts an action the subagent may not take unasked to the user, on the thread it works for. */
  authorize: (place: RunPlace, subagent: string, intent: ToolIntent, signal: AbortSignal) => Promise<ToolDecision>;
  /** Lets go of the session a subagent ran on, and settles once its process is gone. */
  retire: (subagentId: string) => Promise<void>;
};

type SubagentRun = {
  command: InternalStartSubagentCommand;
  runId: string;
  /** The message being written, held until it is whole. */
  writing?: { id: string; text: string };
  /** The last whole message, which is what the subagent comes back with once it ends. */
  said: string;
  spent: number;
  /** Its session, which what it is told next carries on from. */
  continuation?: Continuation;
  /** The engine no longer has that session. */
  lost?: true;
  /** Messages put into this turn that it has yet to take in, which it goes back to work on if it ends first. */
  unread: Map<string, string>;
  /** The question on the user's screen, withdrawn once it is answered any other way. */
  asking?: AbortController;
};

const NOTHING_SAID = "Finished without saying anything.";

const NOTHING_KEPT = "What it knew is gone, so it could not go on. Start a new subagent and say what it needs.";

/**
 * The subagents the app runs itself, each a run of its own on whichever engine it was asked for. It
 * goes by the subagent's id where a run goes by its thread's, and everything it does is told as the
 * thread's own subagents tell it: what it says and uses, what it spends, and how it ended. Its process
 * goes each time it ends, and its session stays with its engine, so a message starts it again from there.
 */
export class SubagentRuns {
  private readonly runs = new Map<string, SubagentRun>();
  /** Sessions on their way out, which a subagent going back to work waits for, since two processes may not write one. */
  private readonly retiring = new Map<string, Promise<unknown>>();
  private readonly coordinator: RunCoordinator;

  constructor(provider: AgentProvider, private readonly emit: (event: SubagentEvent) => void, private readonly options: SubagentRunsOptions) {
    const { browser, simulator, terminal, isWritePathInside } = options;
    const thread = (id: string) => this.runs.get(id)?.command.taskId ?? id;
    this.coordinator = new RunCoordinator(provider, (event) => this.hear(event), {
      runsSubagents: true,
      ...(isWritePathInside ? { isWritePathInside } : {}),
      ...(browser ? { browser: (id: string) => browser(thread(id)) } : {}),
      ...(simulator ? { simulator: (id: string) => simulator(thread(id)) } : {}),
      ...(terminal ? { terminal: (id: string) => terminal(thread(id)) } : {}),
    });
  }

  start(command: InternalStartSubagentCommand) {
    const { type: _type, subagentId: id, followUp, ...work } = command;
    const going = this.runs.get(id);
    if (going) {
      if (!followUp) return;
      going.unread.set(followUp.messageId, command.prompt);
      this.coordinator.steer(id, going.runId, followUp.messageId, command.prompt, true);
      return;
    }
    const { continuation, totalTokens = 0 } = followUp ?? {};
    const run: SubagentRun = { command, runId: randomUUID(), said: "", spent: totalTokens, unread: new Map(), ...(continuation ? { continuation } : {}) };
    this.runs.set(id, run);
    if (followUp) this.report(run, { type: "subagent.status", id, status: "working" });
    if (followUp && !continuation) return this.finish(id, run, "failed", NOTHING_KEPT);
    const begin = () => this.coordinator.start({ ...work, workspaceId: work.workspaceId ?? "", type: "start", channel: "main", taskId: id, runId: run.runId, ...(continuation ? { continuation } : {}) });
    const leaving = this.retiring.get(id);
    if (!leaving) return begin();
    void leaving.then(() => { if (this.runs.get(id) === run) begin(); });
  }

  /** Ends a subagent's process and all it was doing. False when it is none of these. */
  stop(subagentId: string) {
    const run = this.runs.get(subagentId);
    if (!run) return false;
    /** One still waiting for its last session to go has no run to cancel. */
    if (!this.coordinator.cancel(subagentId, run.runId)) this.finish(subagentId, run, "cancelled", undefined);
    return true;
  }

  /** Every other event a run sends is the run's own, and a subagent's has nowhere to show it. */
  private hear(event: AgentEvent) {
    if (!("taskId" in event) || !("runId" in event)) return;
    const run = this.runs.get(event.taskId);
    if (!run || run.runId !== event.runId) return;
    this.receive(event.taskId, run, event);
  }

  private receive(id: string, run: SubagentRun, event: RunEvent) {
    switch (event.type) {
      case "assistant.delta": {
        if (run.writing?.id !== event.messageId) this.flush(id, run);
        const before = run.writing?.text;
        run.writing = { id: event.messageId, text: before === undefined ? event.text : `${before}${event.append ? "" : "\n"}${event.text}` };
        return;
      }
      case "tool.intent": {
        this.flush(id, run);
        const title = toolLabel(event.intent.name);
        this.report(run, { type: "subagent.activity", id, activityId: randomUUID(), kind: "tool", title, text: JSON.stringify(event.intent.input, null, 2) ?? "" });
        this.report(run, { type: "subagent.progress", id, description: run.command.title, lastToolName: title, totalTokens: run.spent });
        return;
      }
      case "context.spent":
        run.spent += event.tokens;
        this.report(run, { type: "subagent.progress", id, description: run.command.title, totalTokens: run.spent });
        return;
      case "continuation.updated":
        run.continuation = event.continuation;
        this.report(run, { type: "subagent.metadata", id, continuation: event.continuation });
        return;
      case "continuation.lost":
        run.lost = true;
        return;
      case "queued.delivered":
        run.unread.delete(event.messageId);
        return;
      case "approval.requested":
        this.ask(id, run, event);
        return;
      case "question.requested":
        /** Nobody is there to answer a subagent, so it goes on without. */
        for (const question of event.request.questions) this.coordinator.dismissQuestion(id, run.runId, event.requestId, question.id);
        return;
      case "run.status":
        if (event.status !== "awaiting-approval") run.asking?.abort();
        if (event.status === "succeeded" || event.status === "failed" || event.status === "cancelled") this.finish(id, run, event.status, event.message);
        return;
      default:
    }
  }

  private ask(id: string, run: SubagentRun, event: Extract<RunEvent, { type: "approval.requested" }>) {
    run.asking?.abort();
    const asking = run.asking = new AbortController();
    const { taskId, workspaceRoot, projectless, title } = run.command;
    void this.options.authorize({ taskId, workspaceRoot, projectless }, title, event.intent, asking.signal).then((decision) => {
      if (!asking.signal.aborted) this.coordinator.decideApproval(id, run.runId, event.approvalId, decision === "allow");
    });
  }

  private flush(id: string, run: SubagentRun) {
    const { writing } = run;
    run.writing = undefined;
    if (!writing?.text.trim()) return;
    run.said = writing.text.trim();
    this.report(run, { type: "subagent.activity", id, activityId: randomUUID(), kind: "text", text: run.said });
  }

  private finish(id: string, run: SubagentRun, status: "succeeded" | "failed" | "cancelled", message: string | undefined) {
    this.flush(id, run);
    this.runs.delete(id);
    const [ended, summary] = status === "succeeded" ? ["completed" as const, run.said || NOTHING_SAID]
      : status === "failed" ? ["failed" as const, run.lost ? NOTHING_KEPT : message || "The subagent stopped working."]
      : ["stopped" as const, ""];
    this.report(run, { type: "subagent.finished", id, status: ended, summary });
    const leaving = Promise.all([this.retiring.get(id), this.options.retire(id)]).catch(() => {}).finally(() => {
      if (this.retiring.get(id) === leaving) this.retiring.delete(id);
    });
    this.retiring.set(id, leaving);
    const [messageId] = run.unread.keys();
    if (messageId === undefined || status === "cancelled") return;
    this.start({ ...run.command, prompt: [...run.unread.values()].join("\n\n"), followUp: { messageId, totalTokens: run.spent, ...(run.continuation ? { continuation: run.continuation } : {}) } });
  }

  private report(run: SubagentRun, report: SubagentReport) {
    this.emit({ ...report, taskId: run.command.taskId });
  }
}
