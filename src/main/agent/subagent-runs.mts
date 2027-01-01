import { randomUUID } from "node:crypto";
import type { AgentEvent, InternalStartSubagentCommand, RunEvent, SubagentEvent } from "../../contracts/ipc.js";
import type { SubagentReport, ToolIntent } from "../../domain/run.js";
import { toolLabel } from "../../domain/tool-call.js";
import type { AgentProvider, ToolDecision } from "./agent-provider.mjs";
import { RunCoordinator, type CoordinatorOptions, type RunPlace } from "./run-coordinator.mjs";

/** The app's tools a subagent reaches, each bound to the thread it works for. */
type SubagentTools = Pick<CoordinatorOptions, "browser" | "simulator" | "terminal">;

type SubagentRunsOptions = SubagentTools & Pick<CoordinatorOptions, "isWritePathInside"> & {
  /** Puts an action the subagent may not take unasked to the user, on the thread it works for. */
  authorize: (place: RunPlace, subagent: string, intent: ToolIntent, signal: AbortSignal) => Promise<ToolDecision>;
  /** Lets go of the session a subagent ran on. */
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
  /** The question on the user's screen, withdrawn once it is answered any other way. */
  asking?: AbortController;
};

const NOTHING_SAID = "Finished without saying anything.";

/**
 * The subagents the app runs itself, each a run of its own on whichever engine it was asked for. It
 * goes by the subagent's id where a run goes by its thread's, and everything it does is told as the
 * thread's own subagents tell it: what it says and uses, what it spends, and how it ended.
 */
export class SubagentRuns {
  private readonly runs = new Map<string, SubagentRun>();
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
    if (this.runs.has(command.subagentId)) return;
    const { type: _type, subagentId, ...work } = command;
    const runId = randomUUID();
    this.runs.set(subagentId, { command, runId, said: "", spent: 0 });
    this.coordinator.start({ ...work, workspaceId: work.workspaceId ?? "", type: "start", channel: "main", taskId: subagentId, runId });
  }

  /** Ends a subagent's process and all it was doing. False when it is none of these. */
  stop(subagentId: string) {
    const run = this.runs.get(subagentId);
    return run ? this.coordinator.cancel(subagentId, run.runId) : false;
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
      : status === "failed" ? ["failed" as const, message || "The subagent stopped working."]
      : ["stopped" as const, ""];
    this.report(run, { type: "subagent.finished", id, status: ended, summary });
    void this.options.retire(id);
  }

  private report(run: SubagentRun, report: SubagentReport) {
    this.emit({ ...report, taskId: run.command.taskId });
  }
}
