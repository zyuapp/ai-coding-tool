/** The subagents the app runs for a thread: starting one on the model it was asked for, and bringing what it came back with to the thread. */
import { WORKTREE_RELEASING_ERROR } from "./errors.js";
import { drained, processStopped, queuedFor, steeredIn } from "./run-queue.js";
import { queuedIn, runsOf, threadEventIn } from "./run-edits.js";
import { andThen, inTurn, type Step } from "./slice.js";
import { spentIn, threadsOf } from "./thread-edits.js";
import type { WorkspaceInput } from "./types.js";
import { threadBusy } from "../run-record.js";
import { catalogOf, engineReadinessOf } from "../state/engines.js";
import type { QueuedMessage } from "../state/runs.js";
import { leavingThreadIds, threadWorkspaceId } from "../thread-location.js";
import { chosenModel } from "../thread-starts.js";
import type { WorkspaceState } from "../workspace-state.js";
import type { StartSubagentCommand, SubagentEvent } from "../../contracts/ipc.js";
import { capabilitiesFor, engineBlocker, modelLabel, modelTakesEffort, policyFor, threadModel } from "../../domain/agent-engine.js";
import { isCoordinator } from "../../domain/coordination.js";
import { originFields } from "../../domain/message-origin.js";
import type { Subagent } from "../../domain/run.js";
import { clampTitle } from "../../domain/thread.js";

/** Each one holds an engine's process, so a thread that asks for too many is told to wait rather than slowing the whole computer. */
const MAX_WORKING_SUBAGENTS = 8;

/**
 * Starts a subagent for a thread. It is on the thread's list from here on, so nothing between this
 * and its process starting can lose it, and a refusal is the asking agent's to hear, not the user's.
 */
export function subagentStarted(state: WorkspaceState, input: Extract<WorkspaceInput, { type: "subagent.start" }>): Step {
  const refused = (message: string): Step => ({ result: { ok: false, message } });
  const thread = state.threads.find((item) => item.id === input.taskId);
  if (!thread || thread.archivedAt !== undefined || thread.resourceStop) return refused("This thread cannot start a subagent now.");
  if (isCoordinator(thread)) return refused("A coordinator hands work to threads the user can see. Start a thread instead.");
  if (state.sideChats.some((chat) => chat.id === thread.id)) return refused("A side chat cannot start a subagent.");
  if (leavingThreadIds(state).has(thread.id)) return refused(WORKTREE_RELEASING_ERROR);
  const catalog = catalogOf(state);
  const choice = chosenModel(state, input, { engine: thread.engine, model: threadModel(catalog, thread), effort: thread.effort });
  if ("error" in choice) return refused(choice.error);
  const { engine, model, effort } = choice;
  const blocked = engineBlocker(engine, engineReadinessOf(state, engine));
  if (blocked) return refused(blocked);
  if (workingSubagents(state) >= MAX_WORKING_SUBAGENTS) return refused(`${MAX_WORKING_SUBAGENTS} subagents are already working. Start this one when one of them is done.`);
  const subagentId = crypto.randomUUID();
  const title = clampTitle(input.description);
  const workspaceId = threadWorkspaceId(state, thread);
  const command: StartSubagentCommand = {
    type: "start-subagent",
    subagentId,
    taskId: thread.id,
    title,
    prompt: input.prompt,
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
  return {
    edits: [threadEventIn(runsOf(state), {
      type: "subagent.started", taskId: thread.id, id: subagentId, description: title, prompt: input.prompt, sessionScoped: true,
      engine, model, ...(modelTakesEffort(catalog, engine, model) ? { effort } : {}),
    })],
    effects: [{ type: "send-run-command", command }],
    result: { ok: true, taskId: thread.id, subagentId },
  };
}

function workingSubagents(state: WorkspaceState) {
  let working = 0;
  for (const subagents of Object.values(state.subagents)) for (const subagent of subagents) if (subagent.engine && subagent.status === "working") working += 1;
  return working;
}

/** What a subagent reports, and, as one the app runs ends, what it spent and what it came back with. */
export function subagentReported(state: WorkspaceState, event: SubagentEvent): Step {
  const reported: Step = { edits: [threadEventIn(runsOf(state), event)] };
  if (event.type !== "subagent.finished") return reported;
  const subagent = state.subagents[event.taskId]?.find((item) => item.id === event.id);
  if (!subagent?.engine || subagent.status !== "working") return reported;
  const { model, totalTokens } = subagent;
  return inTurn(state, reported, [
    (next) => model && totalTokens ? { edits: [spentIn(threadsOf(next), event.taskId, model, totalTokens)] } : {},
    (next) => subagentReturned(next, subagent, event),
  ]);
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
    prompt: `The subagent "${subagent.description}"${ran} you started ${ended}${event.status === "stopped" ? "" : `\n\n${event.summary}`}`,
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

/** A thread's work ending takes the subagents the app runs for it along. */
export function subagentsStopped(state: WorkspaceState, taskId: string): Step {
  const working = (state.subagents[taskId] ?? []).filter((subagent) => subagent.engine && subagent.status === "working");
  return inTurn(state, {}, working.map((subagent) => (next: WorkspaceState) => processStopped(next, taskId, subagent.id)));
}
