import type { CanUseTool, HookCallback, Options, Query, SDKActiveGoalMessage, SDKAPIRetryMessage, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { BUILT_IN_MODELS, claudeEffort, contextWindowLimit, modelTakesEffort, type AgentModel, type ClaudeEffort } from "../../domain/agent-engine.js";
import type { AgentEffort, BackgroundProcess, BackgroundProcessKind, ExecutionPolicy, SubagentMetadata, SubagentReport, ToolIntent } from "../../domain/run.js";
import type { WorkflowReport } from "../../contracts/ipc.js";
import type { UsageLimit } from "../../domain/usage-limit.js";
import { denialReason, type AgentTurn, type ProviderEvent, type ProviderResult, type ProviderRunInput, type SteerQueue, type ToolDecision } from "../agent/agent-provider.mjs";
import { needsSideChatBoundary, SIDE_CHAT_BOUNDARY } from "../agent/side-chat-instructions.mjs";
import { parseWorkflowProgress, workflowProgressOf } from "../agent/workflow-progress.mjs";
import { appendCompleteMarkdown, openMarkdownBuffer, type MarkdownBuffer } from "../agent/markdown-buffer.mjs";
import { grantsTool, toolReach } from "../agent/approval-grant.mjs";
import { BackgroundWork } from "../agent/background-work.mjs";
import { RunningTotals } from "../agent/running-totals.mjs";
import { INTERRUPT_GRACE_MS } from "../agent/session-common.mjs";
import { TurnSlot, type SessionTurn } from "../agent/session-turn.mjs";
import { promptWithSkills, skillNamesOf } from "./claude-skills.mjs";

/** The model the agent process stamps on replies it produced itself: slash commands, interrupts, error notices. */
const SYNTHETIC_MODEL = "<synthetic>";
/** Claude Code's own command for summarizing the session so far. It answers with no model turn. */
const COMPACT_COMMAND = "/compact";

/** A response's usage as the API reports it, whole on a message or in part on a stream frame. */
type ResponseUsage = { input_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null; output_tokens?: number | null };

/** What a response spent: all it read, cached or not, and all it wrote, as Codex counts its totalTokens. */
function tokensOf(usage: ResponseUsage) {
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.output_tokens ?? 0);
}

/** Why a request is being retried, in the user's terms. */
function retryReason(message: SDKAPIRetryMessage): string {
  if (message.error === "overloaded") return "Claude is overloaded.";
  if (message.error === "rate_limit") return "Claude is rate limited.";
  if (message.error_status === null) return "Cannot reach Claude.";
  return `Claude API error ${message.error_status}.`;
}

/** The plan limit the account is held at, if the latest report says requests are being turned away. */
function usageLimitOf(info: SDKRateLimitInfo | null): { limit?: UsageLimit } {
  if (info?.status !== "rejected" || !info.resetsAt) return {};
  /** Extra usage keeps requests going past the plan's limit. */
  if (info.overageStatus === "allowed" || info.overageStatus === "allowed_warning") return {};
  /** Reported in seconds. Only the five-hour window lifts soon enough to resume on its own. */
  return { limit: { resetsAt: info.resetsAt * 1_000, window: info.rateLimitType === undefined || info.rateLimitType === "five_hour" ? "session" : "weekly" } };
}

/** The task types that are processes of their own. Subagents and workflows have a panel already. */
const backgroundProcessKinds: Record<string, BackgroundProcessKind> = {
  local_bash: "shell",
  monitor_mcp: "monitor",
  monitor_ws: "monitor",
};

function backgroundProcesses(tasks: { task_id: string; task_type: string; description: string }[]): BackgroundProcess[] {
  return tasks.flatMap((task) => {
    const kind = backgroundProcessKinds[task.task_type];
    return kind ? [{ id: task.task_id, kind, description: task.description }] : [];
  });
}

/** The effort a run asks the SDK to hold, or null to clear it for a model that takes none. */
function effortFlag(input: { model: AgentModel; effort: AgentEffort }): ClaudeEffort | null {
  return modelTakesEffort(BUILT_IN_MODELS, "claude", input.model) ? claudeEffort(input.effort) : null;
}

export function claudePermissionMode(policy: ExecutionPolicy) {
  return {
    confirm: "default",
    plan: "plan",
    "allow-edits": "acceptEdits",
    autonomous: "auto",
    bypass: "bypassPermissions",
  }[policy] as "default" | "plan" | "acceptEdits" | "auto" | "bypassPermissions";
}

/**
 * What the run says, as the agent process takes it. A message that arrives while the agent is
 * already working is held for the next turn unless it says otherwise, so a steered one asks to be
 * folded into the turn already going — which is the whole of what steering means.
 */
function userMessage(prompt: string, priority?: SDKUserMessage["priority"]): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    session_id: "",
    ...(priority === undefined ? {} : { priority }),
  };
}

function writePathFor(toolName: string, input: unknown) {
  if (!(toolName === "Write" || toolName === "Edit" || toolName === "NotebookEdit")) return undefined;
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const value = record.file_path ?? record.notebook_path;
  return typeof value === "string" ? value : undefined;
}

/** Every skill runs through one tool, so the name carries the skill that was asked for. */
export function toolDisplayName(toolName: string, input: unknown) {
  if (toolName !== "Skill" || !input || typeof input !== "object") return toolName;
  const skill = (input as Record<string, unknown>).skill;
  return typeof skill === "string" && skill ? `Skill: ${skill}` : toolName;
}

function normalizeToolIntent(toolName: string, input: unknown, toolUseID: string): ToolIntent {
  const writePath = writePathFor(toolName, input);
  return { toolId: toolUseID, name: toolDisplayName(toolName, input), input, ...(writePath === undefined ? {} : { writePath }) };
}

type Pending = { message: SDKUserMessage; delivered?: () => void };

/** Everything one turn builds up as it streams, and where what it produces goes. */
type Stream = {
  emit: (event: ProviderEvent) => void;
  /** What the turn is answering with, which is what its context meter is measured against. */
  model?: AgentModel;
  streamedText: Map<string, MarkdownBuffer>;
  activeMainStreamId?: string;
};

function openStream(emit: (event: ProviderEvent) => void, model?: AgentModel): Stream {
  return { emit, ...(model === undefined ? {} : { model }), streamedText: new Map() };
}

/**
 * Whether a run is owed a turn past the one going. Steered messages end the turn they interrupt
 * and are answered together in the one after it, so however many arrive, they add one turn to wait for.
 */
type Owing = { steered: boolean };

/** One turn a run asked for: the stream that answers it, and the promise the answer settles. */
type Turn = Owing & SessionTurn & { stream: Stream };

export type SessionOpener = (prompt: AsyncIterable<SDKUserMessage>, canUseTool: CanUseTool, hooks: Options["hooks"]) => Query;

/**
 * One live Claude session, kept across turns. The agent process, its MCP servers, and everything it
 * left running in the background belong to the session, so a second turn neither pays for a new
 * process nor replays the transcript to resume it. Each turn takes the session in turn: the input
 * stream stays open between them, and the turn ends on its own result.
 */
export class ClaudeSession {
  private sideChatBoundaryPending = false;
  private processStderr = "";

  recordProcessStderr(text: string) { this.processStderr = (this.processStderr + text).slice(-8192); }
  private query: Query | null = null;
  private readonly turns = new TurnSlot<Turn>(INTERRUPT_GRACE_MS, () => this.close());
  private readonly queue: Pending[] = [];
  private waiting: ((next: Pending | null) => void) | null = null;
  private ended = false;
  /** How the stream ended, kept for a run that arrives after the session is already over. */
  private outcome: ProviderResult | null = null;
  /** The turn the agent started itself, once it has a run to report into. Only ever one at a time. */
  private agentTurn: (Owing & { turn: AgentTurn; stream: Stream }) | null = null;
  /** Opens that run. Taken when the session opens: what the agent says between runs is the thread's. */
  private beginAgentTurn: () => AgentTurn | null = () => null;
  /** The workflows running here, with what each has reported spending. One outlives the turn that started it, so the map outlives the turn too. */
  private readonly workflows = new RunningTotals();
  /** Where those workflows report. Taken when the session opens: they belong to the thread, not to a run. */
  private reportWorkflow: (report: WorkflowReport) => void = () => {};
  /** Where subagents report. Taken when the session opens: one launched in the background outlives the turn that launched it. */
  private reportSubagent: (report: SubagentReport) => void = () => {};
  /** What each subagent still running here is called, by task id, and which of them each launching tool call started. */
  private readonly subagentNames = new Map<string, string>();
  private readonly subagentByToolUse = new Map<string, string>();
  /** Launch input and child replies can arrive before task_started connects their tool id to a task. */
  private readonly subagentMetadata = new Map<string, SubagentMetadata>();
  private readonly subagentEfforts = new Map<string, string>();
  private reportGoal: ProviderRunInput["reportGoal"] = () => {};
  private hasGoal = false;
  /** The newest plan limit report; the agent process sends one whenever it changes. */
  private rateLimit: SDKRateLimitInfo | null = null;
  /** What each model response this turn has been counted for so far, by its API message id. */
  private readonly spentById = new RunningTotals();
  /** The response each stream has open and what it read, the main loop's under "" and a subagent's under the call that launched it. */
  private readonly openResponses = new Map<string, { id: string; usage: ResponseUsage }>();
  /** What the agent process left running here: a shell, a monitor, or a task of its own. */
  private readonly background = new BackgroundWork(() => this.busy, () => this.onIdle());
  /** What the agent process called this session. A later run resumes it by this id. */
  sessionId?: string;
  private model?: AgentModel;
  /** The effort flag the session is running under, which is null for a model that takes none. */
  private effort?: ClaudeEffort | null;
  /** Where Claude Code compacts the model's context, which settings can put below the model's own window. */
  private compactionWindow: { model: AgentModel; tokens: number } | null = null;

  constructor(readonly key: string, private readonly onEnded: () => void, private readonly onIdle: () => void = () => {}) {}

  /** A turn is in flight, so the session owes an answer before it can take another. */
  get answering() {
    return this.turns.answering;
  }

  /** Anything closing the session would cut short: a turn in flight, or work the agent left running behind it. */
  get busy() {
    return this.answering || this.agentTurn !== null || this.background.running;
  }

  /** The turn a run asked for, while one is in flight. */
  private get turn() {
    return this.turns.turn;
  }

  get live() {
    return !this.ended;
  }

  open(opener: SessionOpener, seed: ProviderRunInput) {
    this.sideChatBoundaryPending = needsSideChatBoundary(seed);
    this.model = seed.model;
    this.effort = effortFlag(seed);
    this.reportWorkflow = seed.reportWorkflow;
    this.reportSubagent = seed.reportSubagent;
    this.reportGoal = seed.reportGoal;
    this.beginAgentTurn = seed.beginAgentTurn;
    this.background.openWith(seed.reportBackground);
    this.reportGoal({ type: "goal.changed", goal: null });
    this.hasGoal = false;
    this.query = opener(this.stream(), this.canUseTool, {
      PreToolUse: [{ hooks: [this.receiveSubagentEffort] }],
      SubagentStop: [{ hooks: [this.receiveSubagentEffort] }],
    });
    void this.pump();
  }

  /** Whether this session is the one a run means to continue. */
  continues(continuation: string | undefined) {
    return continuation === undefined || continuation === this.sessionId;
  }

  run(input: ProviderRunInput): Promise<ProviderResult> {
    const query = this.query;
    if (this.ended || !query) return Promise.resolve(this.outcome ?? { status: "failed", message: "The agent session ended before the run could start." });
    /** The run supersedes whatever the agent had going on its own, so that turn lets go of its own run. */
    this.endAgentTurn({ status: "cancelled" });
    return this.turns.take(input, {
      open: (base) => ({ ...base, steered: false, stream: openStream((event) => input.emit(event), input.model) }),
      begin: (turn) => { void this.begin(turn); },
      interrupt: () => { void query.interrupt?.()?.catch?.(() => {}); },
    });
  }

  private async begin(turn: Turn) {
    await this.retune(turn.input);
    if (this.turn !== turn) return;
    if (turn.input.operation?.type === "compact") {
      this.push({ message: userMessage(COMPACT_COMMAND) });
      return;
    }
    const asked = await this.withSkills(turn.input.prompt, turn.input.skills);
    if (this.turn !== turn) return;
    // One message keeps the boundary after inherited history without giving Claude an extra turn.
    const prompt = this.sideChatBoundaryPending ? `${SIDE_CHAT_BOUNDARY}\n\nSide-chat request:\n${asked}` : asked;
    this.sideChatBoundaryPending = false;
    this.push({ message: userMessage(prompt) });
    await this.drainSteering(turn.input.steering, (event) => turn.input.emit(event), () => this.turn === turn ? turn : null);
  }

  /** The prompt with the skills it asks for named after it, read against what this session offers. */
  private async withSkills(prompt: string, skills: readonly string[] | undefined) {
    if (!skills?.length) return prompt;
    const known = await Promise.resolve(this.query?.supportedCommands()).then((commands) => skillNamesOf(commands ?? []), () => new Map<string, string>());
    return promptWithSkills(prompt, skills, known);
  }

  /** Kills one task of this session: a shell, a monitor, a workflow, or a subagent. */
  stopProcess(processId: string) {
    void this.query?.stopTask(processId)?.catch?.(() => {});
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    this.background.clear();
    if (this.hasGoal) this.reportGoal({ type: "goal.changed", goal: null });
    this.hasGoal = false;
    this.endAgentTurn({ status: "cancelled" });
    /** The session ending is the end of the subagents it holds: their own notification can no longer come. */
    for (const id of this.subagentNames.keys()) this.reportSubagent({ type: "subagent.finished", id, status: "stopped", summary: "The session ended before this subagent finished." });
    this.subagentNames.clear();
    this.subagentByToolUse.clear();
    this.subagentMetadata.clear();
    this.subagentEfforts.clear();
    /** The session ending is the end of the workflows it holds: their own notification can no longer come. */
    for (const id of this.workflows.keys()) this.reportWorkflow({ type: "workflow.finished", id, status: "stopped", summary: "" });
    this.workflows.clear();
    this.turns.settle({ status: "cancelled" });
    this.wake(null);
    this.query?.close();
    this.query = null;
    this.onEnded();
  }

  /** A live session takes its settings as changes rather than as a reason to start over. */
  private async retune(input: ProviderRunInput) {
    const query = this.query;
    if (!query) return;
    if (this.model !== input.model) {
      this.model = input.model;
      await query.setModel?.(input.model)?.catch?.(() => {});
    }
    /** A run can leave plan mode itself, so the policy is re-stated every turn rather than only when it changes. */
    await query.setPermissionMode?.(claudePermissionMode(input.policy))?.catch?.(() => {});
    const effort = effortFlag(input);
    if (this.effort !== effort) {
      this.effort = effort;
      await query.applyFlagSettings?.({ effortLevel: effort })?.catch?.(() => {});
    }
    void this.readCompactionWindow(query, input.model);
  }

  /** Read every turn, since a model switch or /autocompact moves the window. */
  private async readCompactionWindow(query: Query, model: AgentModel) {
    const usage = await query.getContextUsage?.({ detail: "summary" })?.catch?.(() => null);
    if (usage?.rawMaxTokens && this.model === model) this.compactionWindow = { model, tokens: usage.rawMaxTokens };
  }

  /** Feeds one run's steered messages into the session for as long as that run is the one going. */
  private async drainSteering(steering: SteerQueue, emit: (event: ProviderEvent) => void, owing: () => Owing | null) {
    for (let steer = await steering.next(); steer; steer = await steering.next()) {
      const prompt = await this.withSkills(steer.prompt, steer.skills);
      const owed = owing();
      if (!owed) return;
      owed.steered = true;
      this.push({ message: userMessage(prompt, "now"), delivered: () => emit({ type: "steered", messageId: steer.messageId }) });
    }
  }

  /**
   * Whether this result ends a turn a steered message cut short rather than the run. The run's
   * verdict is the last turn's: what it says about work the steering called off is not an answer.
   */
  private absorbedSteering() {
    const owing: Owing | null = this.turn ?? this.agentTurn;
    if (!owing?.steered) return false;
    owing.steered = false;
    return true;
  }

  /**
   * The session's input, open for as long as the session is. A steered message joins the turn that
   * is going instead of waiting for the next one, and only counts as delivered once the SDK has
   * taken it.
   */
  private async *stream(): AsyncGenerator<SDKUserMessage> {
    while (!this.ended) {
      const pending = this.queue.shift() ?? await new Promise<Pending | null>((resolve) => { this.waiting = resolve; });
      if (!pending) return;
      yield pending.message;
      pending.delivered?.();
    }
  }

  private push(pending: Pending) {
    if (this.waiting) this.wake(pending);
    else this.queue.push(pending);
  }

  private wake(pending: Pending | null) {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.(pending);
  }

  private finish(result: ProviderResult) {
    this.outcome = result;
    this.turns.settle(result);
    this.endAgentTurn(result);
  }

  /** Ends whichever turn is in flight: the one a run asked for, or the one the agent started itself. */
  private conclude(result: ProviderResult) {
    if (this.turn) this.turns.settle(result);
    else this.endAgentTurn(result);
  }

  /**
   * Where the message goes. Between runs the agent still speaks — a workflow reports what it
   * produced, and work that outlived its run still asks before it acts — so a turn nobody asked
   * for is given a run of its own rather than dropped.
   */
  private streamFor(message: SDKMessage): Stream | null {
    /** What a subagent says is its own: recognized, it was already reported as activity; unrecognized, it belongs nowhere. */
    if ((message.type === "assistant" || message.type === "stream_event") && message.parent_tool_use_id) return null;
    if (this.turn) return this.turn.stream;
    if (this.agentTurn) return this.agentTurn.stream;
    /** A session that has ended opens no turn for a message the agent had already sent. */
    if (this.ended || message.type !== "assistant" && message.type !== "stream_event") return null;
    return this.openAgentTurn()?.stream ?? null;
  }

  private openAgentTurn() {
    if (this.agentTurn) return this.agentTurn;
    const turn = this.beginAgentTurn();
    if (!turn) return null;
    const open = { turn, steered: false, stream: openStream((event) => turn.emit(event), this.model) };
    this.agentTurn = open;
    void this.drainSteering(turn.steering, (event) => turn.emit(event), () => this.agentTurn === open ? open : null);
    return this.agentTurn;
  }

  private endAgentTurn(result: ProviderResult) {
    const open = this.agentTurn;
    if (!open) return;
    this.agentTurn = null;
    open.turn.end(result);
  }

  private async pump() {
    try {
      for await (const message of this.query as Query) this.receive(message as SDKMessage | SDKActiveGoalMessage);
      this.finish({ status: "succeeded" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const diagnostic = /Claude Code process (?:exited|terminated)/.test(reason) && this.processStderr.trim() ? `. stderr: ${this.processStderr.trim()}` : "";
      this.finish({ status: "failed", message: reason + diagnostic, ...usageLimitOf(this.rateLimit) });
    } finally {
      this.close();
    }
  }

  private receive(message: SDKMessage | SDKActiveGoalMessage) {
    if (message.type === "active_goal") {
      this.hasGoal = message.value !== null;
      this.reportGoal({
        type: "goal.changed",
        goal: message.value ? {
          objective: message.value.condition,
          status: "active",
          iterations: message.value.iterations,
          ...(message.value.last_reason ? { lastReason: message.value.last_reason } : {}),
        } : null,
      });
      return;
    }
    if (message.type === "system" && message.subtype === "init") this.sessionId = message.session_id;
    if (message.type === "rate_limit_event") {
      this.rateLimit = message.rate_limit_info;
      return;
    }
    /** Taken before the stream guard: what the agent leaves running outlives the turn that started it. */
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      this.background.replace(backgroundProcesses(message.tasks), message.tasks.map((task) => task.task_id));
    }
    /** Taken before subagents claim their messages, since what they spend is the run's too. */
    this.receiveSpend(message);
    if (this.receiveWorkflow(message)) return;
    this.receiveSubagentMetadata(message);
    if (this.receiveSubagent(message)) return;
    const stream = this.streamFor(message);
    if (!stream) return;
    if (message.type === "system" && message.subtype === "init") {
      stream.emit({ type: "continuation", continuation: { provider: "claude", value: message.session_id } });
    } else if (message.type === "system" && message.subtype === "compact_boundary") {
      stream.emit({
        type: "compaction",
        trigger: message.compact_metadata.trigger,
        preTokens: message.compact_metadata.pre_tokens,
        ...(message.compact_metadata.post_tokens === undefined ? {} : { postTokens: message.compact_metadata.post_tokens }),
      });
    } else if (message.type === "system" && message.subtype === "api_retry") {
      stream.emit({ type: "retry", message: retryReason(message), attempt: message.attempt, maxRetries: message.max_retries });
    } else if (message.type === "system" && message.subtype === "status" && (message.status === "compacting" || message.compact_result)) {
      stream.emit({
        type: "compaction-status",
        compacting: message.status === "compacting",
        ...(message.compact_result === "failed" ? { error: message.compact_error ?? "Context compaction failed." } : {}),
      });
    } else if (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_start") {
      stream.activeMainStreamId = message.event.message.id;
      stream.streamedText.set(stream.activeMainStreamId, openMarkdownBuffer());
    } else if (message.type === "stream_event" && !message.parent_tool_use_id && stream.activeMainStreamId && message.event.type === "content_block_delta" && message.event.delta.type === "text_delta") {
      const buffered = stream.streamedText.get(stream.activeMainStreamId);
      if (buffered) {
        const complete = appendCompleteMarkdown(buffered, message.event.delta.text);
        if (complete) stream.emit({ type: "assistant", messageId: stream.activeMainStreamId, text: complete, append: true });
        stream.emit({ type: "assistant-tail", messageId: stream.activeMainStreamId, text: buffered.text });
      }
    } else if (message.type === "assistant") {
      const streamId = message.message.id;
      const streamed = stream.streamedText.get(streamId);
      if (streamed !== undefined) {
        if (streamed.text) stream.emit({ type: "assistant", messageId: streamId, text: streamed.text, append: true });
        stream.streamedText.delete(streamId);
        if (stream.activeMainStreamId === streamId) stream.activeMainStreamId = undefined;
      }
      for (const block of message.message.content) {
        /** A synthetic error repeats what the run's failure reports. */
        if (block.type === "text" && streamed === undefined && block.text.trim() && !(message.error && message.message.model === SYNTHETIC_MODEL)) {
          stream.emit({ type: "assistant", messageId: message.uuid, text: block.text });
        } else if (block.type === "tool_use") {
          stream.emit({ type: "tool", intent: normalizeToolIntent(block.name, block.input, block.id) });
        }
      }
      /** A synthetic reply costs no context and counts none, so reporting it would blank the meter. */
      if (message.message.model !== SYNTHETIC_MODEL && stream.model) {
        const usage = message.message.usage;
        stream.emit({
          type: "usage",
          tokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
          limit: this.compactionWindow?.model === stream.model ? this.compactionWindow.tokens : contextWindowLimit(BUILT_IN_MODELS, "claude", stream.model),
          model: message.message.model,
        });
      }
    } else if (message.type === "result") {
      /** The open input stream keeps the session alive, so the turn's result is what ends the run. */
      if (this.absorbedSteering()) return;
      if (message.subtype !== "success" || message.is_error) {
        this.conclude({ status: "failed", message: message.subtype === "success" ? message.result : message.errors.join("\n"), ...usageLimitOf(this.rateLimit) });
        /** A turn that broke leaves a session nobody can vouch for; the next run resumes it instead. */
        this.close();
        return;
      }
      this.conclude({ status: "succeeded" });
    }
  }

  /**
   * Counts what a model response spent on the run in flight, whether the main loop or a subagent asked
   * for it. The SDK sends one message per content block, each under the response's id with its usage
   * so far, and only the stream's closing delta carries all the response wrote, so a response adds only
   * what it grew by since it was last seen. Work going on between runs has no run to count it, and a
   * synthetic reply spent nothing.
   */
  private receiveSpend(message: SDKMessage) {
    if (message.type === "result") {
      this.spentById.clear();
      this.openResponses.clear();
    } else if (message.type === "assistant" && message.message.model !== SYNTHETIC_MODEL && message.message.usage) {
      this.spend(message, message.message.id, tokensOf(message.message.usage));
    } else if (message.type === "stream_event" && message.event.type === "message_start" && message.event.message.model !== SYNTHETIC_MODEL) {
      const { id, usage } = message.event.message;
      if (id && usage) this.openResponses.set(message.parent_tool_use_id ?? "", { id, usage });
    } else if (message.type === "stream_event" && message.event.type === "message_delta") {
      const key = message.parent_tool_use_id ?? "";
      const response = this.openResponses.get(key);
      if (!response) return;
      this.openResponses.delete(key);
      const { usage } = message.event;
      this.spend(message, response.id, tokensOf({
        input_tokens: usage.input_tokens ?? response.usage.input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? response.usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? response.usage.cache_read_input_tokens,
        output_tokens: usage.output_tokens,
      }));
    }
  }

  /** Adds what a response grew to since it was last counted. A subagent's spend is the run's, though its messages are its own. */
  private spend(message: SDKMessage & { parent_tool_use_id: string | null }, responseId: string, total: number) {
    const stream = message.parent_tool_use_id ? (this.turn ?? this.agentTurn)?.stream : this.streamFor(message);
    if (!stream) return;
    const grown = this.spentById.grow(responseId, total);
    if (grown) stream.emit({ type: "spend", tokens: grown });
  }

  /**
   * Counts what a workflow spent on the run in flight. Its agents' replies never reach this stream,
   * so the running total its progress reports is all there is to read; each report adds what it grew
   * by, and one arriving between runs moves the total without counting.
   */
  private spendWorkflow(id: string, total: number) {
    const grown = this.workflows.grow(id, total);
    if (grown) (this.turn ?? this.agentTurn)?.stream.emit({ type: "spend", tokens: grown });
  }

  /** Hooks report the child's effective effort, including model downgrades and agent-definition overrides. */
  private receiveSubagentEffort: HookCallback = async (input) => {
    const id = input.agent_id;
    const effort = input.effort?.level;
    if (this.ended || !id || !effort || this.subagentEfforts.get(id) === effort) return {};
    this.subagentEfforts.set(id, effort);
    if (this.subagentNames.has(id)) this.reportSubagent({ type: "subagent.metadata", id, effort });
    if (this.subagentEfforts.size > 1_000) this.subagentEfforts.delete(this.subagentEfforts.keys().next().value!);
    return {};
  };

  /** The child reply identifies its actual model; the parent's settings cannot account for agent-definition overrides. */
  private receiveSubagentMetadata(message: SDKMessage) {
    const remember = (toolId: string, metadata: SubagentMetadata) => {
      const previous = this.subagentMetadata.get(toolId);
      if (Object.entries(metadata).every(([key, value]) => previous?.[key as keyof SubagentMetadata] === value)) return;
      this.subagentMetadata.set(toolId, { ...previous, ...metadata });
      const id = this.subagentByToolUse.get(toolId);
      if (id) this.reportSubagent({ type: "subagent.metadata", id, ...metadata });
      /** Calls that fail before task_started have no finish event to release them. */
      if (this.subagentMetadata.size > 1_000) this.subagentMetadata.delete(this.subagentMetadata.keys().next().value!);
    };
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type !== "tool_use" || (block.name !== "Agent" && block.name !== "Task")) continue;
        const input = block.input as Record<string, unknown> | null;
        if (input && typeof input.prompt === "string") remember(block.id, { prompt: input.prompt });
      }
      if (message.parent_tool_use_id && message.message.model && message.message.model !== SYNTHETIC_MODEL) {
        remember(message.parent_tool_use_id, { model: message.message.model });
      }
    } else if (message.type === "stream_event" && message.parent_tool_use_id && message.event.type === "message_start") {
      const model = message.event.message.model;
      if (model && model !== SYNTHETIC_MODEL) remember(message.parent_tool_use_id, { model });
    }
  }

  /** Whether the message belonged to a subagent. Read before the stream guard, so one running in the background reports between turns too. */
  private receiveSubagent(message: SDKMessage) {
    if (message.type === "assistant" && message.parent_tool_use_id) {
      const id = this.subagentByToolUse.get(message.parent_tool_use_id);
      if (!id) return false;
      for (const block of message.message.content) {
        if (block.type === "text" && block.text.trim()) {
          this.reportSubagent({ type: "subagent.activity", id, activityId: `${message.uuid}:text`, kind: "text", text: block.text });
        } else if (block.type === "tool_use") {
          this.reportSubagent({ type: "subagent.activity", id, activityId: block.id, kind: "tool", title: toolDisplayName(block.name, block.input), text: JSON.stringify(block.input, null, 2) });
        }
      }
      return true;
    }
    if (message.type !== "system") return false;
    if (message.subtype === "task_started" && message.subagent_type) {
      this.subagentNames.set(message.task_id, message.description);
      if (message.tool_use_id) this.subagentByToolUse.set(message.tool_use_id, message.task_id);
      this.reportSubagent({
        type: "subagent.started", id: message.task_id, description: message.description,
        ...(message.subagent_type ? { agentType: message.subagent_type } : {}), sessionScoped: true,
        ...(message.tool_use_id ? this.subagentMetadata.get(message.tool_use_id) : {}),
        ...(message.prompt !== undefined ? { prompt: message.prompt } : {}),
        ...(this.subagentEfforts.has(message.task_id) ? { effort: this.subagentEfforts.get(message.task_id) } : {}),
      });
      return true;
    }
    if (message.subtype === "task_progress" && (message.subagent_type || this.subagentNames.has(message.task_id))) {
      this.reportSubagent({
        type: "subagent.progress",
        id: message.task_id,
        /** A progress report describes the step it is on, so the name is the one it started with. */
        description: this.subagentNames.get(message.task_id) ?? message.description,
        ...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
        ...(message.summary ? { summary: message.summary } : {}),
        totalTokens: message.usage.total_tokens,
      });
      return true;
    }
    if (message.subtype === "task_notification" && this.subagentNames.has(message.task_id)) {
      this.subagentNames.delete(message.task_id);
      this.subagentEfforts.delete(message.task_id);
      for (const [toolUseId, id] of this.subagentByToolUse) {
        if (id === message.task_id) {
          this.subagentByToolUse.delete(toolUseId);
          this.subagentMetadata.delete(toolUseId);
        }
      }
      this.reportSubagent({ type: "subagent.finished", id: message.task_id, status: message.status === "completed" ? "completed" : message.status, summary: message.summary });
      return true;
    }
    return false;
  }

  /** Whether the message belonged to a workflow. Read before the stream guard, so a workflow reports between turns too. */
  private receiveWorkflow(message: SDKMessage) {
    if (message.type !== "system") return false;
    if (message.subtype === "task_started" && message.task_type === "local_workflow") {
      this.workflows.set(message.task_id, 0);
      this.reportWorkflow({
        type: "workflow.started",
        id: message.task_id,
        name: message.workflow_name ?? message.description,
        description: message.description,
      });
      return true;
    }
    if (message.subtype === "task_progress" && this.workflows.has(message.task_id)) {
      this.spendWorkflow(message.task_id, message.usage.total_tokens);
      /** The tree rides along with some frames and not others; a frame without one has nothing to say. */
      const progress = parseWorkflowProgress(workflowProgressOf(message));
      if (progress) {
        this.reportWorkflow({
          type: "workflow.progress",
          id: message.task_id,
          phases: progress.phases,
          agents: progress.agents,
          totalTokens: message.usage.total_tokens,
          totalToolCalls: message.usage.tool_uses,
        });
      }
      return true;
    }
    if (message.subtype === "task_notification" && this.workflows.has(message.task_id)) {
      if (message.usage) this.spendWorkflow(message.task_id, message.usage.total_tokens);
      this.workflows.delete(message.task_id);
      this.reportWorkflow({
        type: "workflow.finished",
        id: message.task_id,
        status: message.status === "completed" ? "completed" : message.status === "failed" ? "failed" : "stopped",
        summary: message.summary,
      });
      return true;
    }
    return false;
  }

  private readonly canUseTool: CanUseTool = async (toolName, toolInput, options) => {
    const turn = this.turn;
    const allow = { behavior: "allow" as const, updatedInput: toolInput, toolUseID: options.toolUseID };
    const answered = (decision: ToolDecision) => decision === "allow"
      ? allow
      : { behavior: "deny" as const, message: denialReason(decision), toolUseID: options.toolUseID };
    if (grantsTool(toolReach(toolName), turn?.input)) return allow;
    if (turn) return answered(await turn.input.authorize(normalizeToolIntent(toolName, toolInput, options.toolUseID)));
    /** Work that outlived its run still has to ask, so the turn the agent started takes the question. */
    const agentTurn = this.openAgentTurn();
    if (!agentTurn) return { behavior: "deny", message: "The run this call belongs to is over.", toolUseID: options.toolUseID };
    return answered(await agentTurn.turn.authorize(normalizeToolIntent(toolName, toolInput, options.toolUseID)));
  };
}
