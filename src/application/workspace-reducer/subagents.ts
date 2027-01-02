/** The subagents the app runs for a thread: starting one on the model it was asked for, saying more to it, and bringing what it came back with to the thread. */
import { WORKTREE_RELEASING_ERROR } from "./errors.js";
import { drained, processStopped, queuedFor, steeredIn } from "./run-queue.js";
import { queuedIn, runsOf, threadEventIn } from "./run-edits.js";
import { andThen, inTurn, type Step } from "./slice.js";
import { spentIn, threadsOf } from "./thread-edits.js";
import type { WorkspaceEffect, WorkspaceInput } from "./types.js";
import { threadBusy } from "../run-record.js";
import { catalogOf, engineReadinessOf } from "../state/engines.js";
import type { QueuedMessage } from "../state/runs.js";
import { leavingThreadIds, threadWorkspaceId } from "../thread-location.js";
import { chosenModel } from "../thread-starts.js";
import type { WorkspaceState } from "../workspace-state.js";
import type { StartSubagentCommand, SubagentEvent } from "../../contracts/ipc.js";
import { capabilitiesFor, engineBlocker, isAgentEngine, modelLabel, modelTakesEffort, policyFor, threadModel } from "../../domain/agent-engine.js";
import { isCoordinator } from "../../domain/coordination.js";
import { originFields } from "../../domain/message-origin.js";
import type { AgentEffort, Subagent } from "../../domain/run.js";
import { clampTitle, type Thread } from "../../domain/thread.js";

/** Each one holds an engine's process, so a thread that asks for too many is told to wait rather than slowing the whole computer. */
const MAX_WORKING_SUBAGENTS = 8;

/**
 * Starts a subagent for a thread. It is on the thread's list from here on, so nothing between this
 * and its process starting can lose it, and a refusal is the asking agent's to hear, not the user's.
 */
export function subagentStarted(state: WorkspaceState, input: Extract<WorkspaceInput, { type: "subagent.start" }>): Step {
  const thread = employer(state, input.taskId);
  if ("error" in thread) return refused(thread.error);
  const ready = readied(state, thread, input);
  if ("error" in ready) return refused(ready.error);
  if (workingSubagents(state) >= MAX_WORKING_SUBAGENTS) return refused(`${MAX_WORKING_SUBAGENTS} subagents are already working. Start this one when one of them is done.`);
  const { engine, model, effort } = ready;
  const subagentId = crypto.randomUUID();
  const title = clampTitle(input.description);
  return {
    edits: [threadEventIn(runsOf(state), {
      type: "subagent.started", taskId: thread.id, id: subagentId, description: title, prompt: input.prompt, sessionScoped: true,
      engine, model, ...(modelTakesEffort(catalogOf(state), engine, model) ? { effort } : {}),
    })],
    effects: [{ type: "send-run-command", command: { ...ready, subagentId, title, prompt: input.prompt } }],
    result: { ok: true, taskId: thread.id, subagentId },
  };
}

/**
 * Says more to a subagent the app runs. One still working takes it in between steps; one that ended,
 * however it did, goes back to work on the same model with all it knew. Which of the two it is by the
 * time the message lands is the agent process's to say, so both go the same way.
 */
export function subagentMessaged(state: WorkspaceState, input: Extract<WorkspaceInput, { type: "subagent.message" }>): Step {
  const thread = employer(state, input.taskId);
  if ("error" in thread) return refused(thread.error);
  const subagent = named(state.subagents[thread.id] ?? [], input.subagent);
  if ("error" in subagent) return refused(subagent.error);
  const { id, description, model, engine, effort, continuation } = subagent;
  if (subagent.stopping) return refused(`"${description}" is being stopped. Message it once it has.`);
  if (subagent.status !== "working") {
    if (!continuation) return refused(`"${description}" kept nothing to go on from. Start a new subagent and say what it needs.`);
    if (workingSubagents(state) >= MAX_WORKING_SUBAGENTS) return refused(`${MAX_WORKING_SUBAGENTS} subagents are already working. Message this one when one of them is done.`);
  }
  const ready = readied(state, thread, { model, engine: isAgentEngine(engine) ? engine : undefined, effort: effort as AgentEffort | undefined });
  if ("error" in ready) return refused(ready.error);
  const messageId = crypto.randomUUID();
  const said = threadEventIn(runsOf(state), { type: "subagent.activity", taskId: thread.id, id, activityId: messageId, kind: "message", text: input.text });
  return {
    edits: [threadEventIn(said, { type: "subagent.status", taskId: thread.id, id, status: "working" })],
    effects: [
      /** What is said from here on is kept after the log it had, which a restart leaves in the store. */
      ...(subagent.activity.length ? [] : [{ type: "load-subagent-activity" as const, taskId: thread.id, subagentId: id }]),
      { type: "send-run-command", command: { ...ready, subagentId: id, title: description, prompt: input.text, followUp: { messageId, totalTokens: subagent.totalTokens ?? 0, ...(continuation ? { continuation } : {}) } } },
    ],
    result: { ok: true, taskId: thread.id, subagentId: id },
  };
}

const refused = (message: string): Step => ({ result: { ok: false, message } });

/** The thread a subagent would work for, or why it can have none work now. */
function employer(state: WorkspaceState, taskId: string): Thread | { error: string } {
  const thread = state.threads.find((item) => item.id === taskId);
  if (!thread || thread.archivedAt !== undefined || thread.resourceStop) return { error: "This thread cannot use a subagent now." };
  if (isCoordinator(thread)) return { error: "A coordinator hands work to threads the user can see. Start a thread instead." };
  if (state.sideChats.some((chat) => chat.id === thread.id)) return { error: "A side chat cannot use a subagent." };
  return leavingThreadIds(state).has(thread.id) ? { error: WORKTREE_RELEASING_ERROR } : thread;
}

/** The app-run subagent a thread means, by its ID or by a description only one of them has. */
function named(subagents: readonly Subagent[], name: string): Subagent | { error: string } {
  const own = subagents.filter((subagent) => subagent.engine);
  const found = own.filter((subagent) => subagent.id === name);
  const matches = found.length ? found : own.filter((subagent) => subagent.description === name);
  if (matches.length === 1) return matches[0]!;
  const offered = (matches.length ? matches : own).slice(-10).map((subagent) => `"${subagent.description}" (${subagent.id})`).join(", ");
  if (matches.length) return { error: `More than one subagent is called "${name}". Pass the ID of one: ${offered}.` };
  return { error: offered ? `No subagent started with start_subagent is "${name}". This thread has ${offered}.` : "This thread has started no subagent with start_subagent." };
}

/** How a subagent of `thread` runs on what was asked for, short of who it is and what it is told. */
function readied(state: WorkspaceState, thread: Thread, asked: Parameters<typeof chosenModel>[1]): Omit<StartSubagentCommand, "subagentId" | "title" | "prompt"> | { error: string } {
  const choice = chosenModel(state, asked, { engine: thread.engine, model: threadModel(catalogOf(state), thread), effort: thread.effort });
  if ("error" in choice) return choice;
  const { engine, model, effort } = choice;
  const blocked = engineBlocker(engine, engineReadinessOf(state, engine));
  if (blocked) return { error: blocked };
  const workspaceId = threadWorkspaceId(state, thread);
  return {
    type: "start-subagent",
    taskId: thread.id,
    ...(workspaceId ? { workspaceId } : {}),
    policy: policyFor(engine, thread.executionPolicy),
    engine,
    model,
    effort,
    ...(capabilitiesFor(engine).fastMode ? { fastMode: thread.fastMode ?? false } : {}),
    ...(state.chromeBrowser && capabilitiesFor(engine).chromeBrowser ? { chromeBrowser: true as const } : {}),
    ...(state.computerUse ? {} : { computerUseTools: false as const }),
    ...(state.browserTools ? {} : { browserTools: false as const }),
    ...(state.simulator.availability.status === "available" ? {} : { simulatorTools: false as const }),
  };
}

function workingSubagents(state: WorkspaceState) {
  let working = 0;
  for (const subagents of Object.values(state.subagents)) for (const subagent of subagents) if (subagent.engine && subagent.status === "working") working += 1;
  return working;
}

/** What a subagent reports, and, for one the app runs, what it spends and, each time it ends, what it came back with. */
export function subagentReported(state: WorkspaceState, event: SubagentEvent): Step {
  const reported: Step = { edits: [threadEventIn(runsOf(state), event)] };
  if (event.type !== "subagent.finished" && event.type !== "subagent.progress") return reported;
  const subagent = state.subagents[event.taskId]?.find((item) => item.id === event.id);
  if (!subagent?.engine) return reported;
  if (event.type === "subagent.finished") return subagent.status === "working" ? andThen(state, reported, (next) => subagentReturned(next, subagent, event)) : reported;
  const { model } = subagent;
  /** It counts up over all its turns, so what is new is what it grew by. */
  const spent = event.totalTokens - (subagent.totalTokens ?? 0);
  return model && spent > 0 ? andThen(state, reported, (next) => ({ edits: [spentIn(threadsOf(next), event.taskId, model, spent)] })) : reported;
}

/**
 * Brings a subagent's result to its thread as a message: into the run going there, or by a run of its
 * own when there is none. One that was stopped comes back with nothing, so only a run still going,
 * which may be waiting on it, is told.
 */
function subagentReturned(state: WorkspaceState, subagent: Subagent, event: Extract<SubagentEvent, { type: "subagent.finished" }>): Step {
  const { taskId } = event;
  const thread = state.threads.find((item) => item.id === taskId);
  const active = state.activeRuns[taskId];
  if (!thread || thread.archivedAt !== undefined || thread.resourceStop) return {};
  if (event.status === "stopped" && (!active || active.cancelling || active.operation)) return {};
  const ran = subagent.model ? ` (${modelLabel(catalogOf(state), subagent.engine, subagent.model)})` : "";
  const ended = { completed: "finished. Its result:", failed: "failed:", stopped: "was stopped before it finished." }[event.status];
  const message: QueuedMessage = {
    id: crypto.randomUUID(),
    text: event.status === "completed" ? event.summary : event.status === "failed" ? `Failed: ${event.summary}` : "Stopped before it finished.",
    prompt: `The subagent "${subagent.description}"${ran} you started, ID ${subagent.id}, ${ended}${event.status === "stopped" ? "" : `\n\n${event.summary}`}`,
    ...originFields({ kind: "subagent", id: subagent.id, title: subagent.description }),
    attachments: [],
  };
  const waiting: Step = { edits: [queuedIn(runsOf(state), taskId, [...queuedFor(state, taskId), message])] };
  return andThen(state, waiting, (next) => active ? subagentsSteered(next, taskId) : threadBusy(next, taskId) ? {} : drained(next, taskId, "deliver"));
}

/** Everything the thread's subagents came back with that still waits, put into the run going there. An operation takes no messages. */
export function subagentsSteered(state: WorkspaceState, taskId: string): Step {
  const active = state.activeRuns[taskId];
  if (!active || active.cancelling || active.operation) return {};
  const waiting = queuedFor(state, taskId).filter((message) => message.origin?.kind === "subagent" && !message.steering);
  return inTurn(state, {}, waiting.map((message) => (next: WorkspaceState) => steeredIn(next, active, message)));
}

/** Threads gone for good take their subagents' sessions along, which nothing else would ever find. */
export function subagentSessionsDropped(subagents: readonly Subagent[]): WorkspaceEffect[] {
  const sessions = subagents.flatMap(({ continuation }) => continuation ? [continuation] : []);
  return sessions.length ? [{ type: "delete-sessions", sessions }] : [];
}

/** A thread's work ending takes the subagents the app runs for it along. */
export function subagentsStopped(state: WorkspaceState, taskId: string): Step {
  const working = (state.subagents[taskId] ?? []).filter((subagent) => subagent.engine && subagent.status === "working");
  return inTurn(state, {}, working.map((subagent) => (next: WorkspaceState) => processStopped(next, taskId, subagent.id)));
}
