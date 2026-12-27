/** A coordinator's suggestions, filed, started, turned down and settled, and the threads it and those under it start on other computers. */
import { reduceSending } from "./sending.js";
import { elsewhereStartingIn, proposalSettledIn, proposalStartingIn, runsOf } from "./run-edits.js";
import { now } from "./shared.js";
import { afterward, andThen, applied, failed, type SliceTransition, type Step } from "./slice.js";
import { editThread, threadsOf } from "./thread-edits.js";
import type { WorkspaceEffect, WorkspaceInput, WorkspaceTransition } from "./types.js";
import { coordinationNote, memoryPrompt } from "../coordination-messages.js";
import { caughtStartComputer, catchesStart, withoutCaughtStart, withStartLanded } from "../outstanding-stops.js";
import { elsewherePlace, newThreadSend, proposalSend, type NewThreadSend } from "../thread-starts.js";
import { ledStartRefusal, sendFor } from "../computers.js";
import type { PairedComputer } from "../state/computers.js";
import { remotelyLedThreads } from "../state/threads.js";
import type { WorkspaceState } from "../workspace-state.js";
import { supportsComputerCommand } from "../../contracts/computer-capabilities.js";
import type { AppCommand } from "../../contracts/commands.js";
import type { WorkspaceCommandResult } from "../../contracts/workspace-result.js";
import { coordinatorOf, isCoordinator, withCoordinationNote, withoutProposals, withProposalCarried, withProposalError, withProposals, type CoordinationThread, type ThreadProposal } from "../../domain/coordination.js";
import type { Thread } from "../../domain/thread.js";

export const PROPOSAL_INPUTS = ["coordination.proposed", "coordination.start-elsewhere", "proposal.dismiss", "proposal.start", "proposal.settled"] as const;
type ProposalInput = Extract<WorkspaceInput, { type: (typeof PROPOSAL_INPUTS)[number] }>;

/** What a suggestion changes: coordination's own thread fields, and which suggestions the runs have starting. */
type ProposalStep = Step<CoordinationThread>;

const ASKER_GONE = "The thread that asked for this no longer works under this coordinator.";

export function reduceProposals(state: WorkspaceState, input: ProposalInput): SliceTransition<Record<never, never>, CoordinationThread> {
  if (input.type === "proposal.start" || input.type === "proposal.settled") return proposalStarts(state, input);
  switch (input.type) {
    /** Suggestions wait for the user, as many as there is room for. Nothing starts until the user starts it. */
    case "coordination.proposed": {
      const lead = state.threads.find((item) => item.id === input.taskId);
      if (!lead || !isCoordinator(lead)) return {};
      const proposed = withProposals(lead, input.proposals);
      if (proposed === lead) return {};
      return { edits: [editThread(threadsOf<CoordinationThread>(state), lead.id, () => ({ proposals: proposed.proposals }))] };
    }

    case "coordination.start-elsewhere":
      return startElsewhere(state, input);

    /**
     * What the user turned down is gone, and its coordinator hears so with its next wake. One already
     * starting is past turning down. One carried to another computer may have started there with its
     * answer lost, so it is given up on rather than declined.
     */
    case "proposal.dismiss": {
      const lead = state.threads.find((item) => item.id === input.taskId);
      if (!lead || !isCoordinator(lead)) return {};
      const declined = targetedProposals(state, lead, input);
      if (!declined.length) return {};
      const note = coordinationNote(lead.id, declinedText(declined), now(), { quiet: true });
      return { edits: [editThread(threadsOf<CoordinationThread>(state), lead.id, (item) => {
        const told = withCoordinationNote(withoutProposals(item, new Set(declined.map((proposal) => proposal.id))), note);
        return { proposals: told.proposals, coordinationNotes: told.coordinationNotes };
      })] };
    }
  }
}

function declinedText(declined: readonly ThreadProposal[]): string {
  const titles = declined.flatMap((proposal) => proposal.carried ? [] : [`"${proposal.title}"`]);
  const givenUp = declined.flatMap(({ carried, title, place }) => carried && place.computer ? [`The user gave up on starting "${title}" on ${place.computer.name}. If it started there after all, you will hear from it.`] : []);
  const said = titles.length === 0 ? []
    : titles.length === 1 ? [`The user declined the suggested thread ${titles[0]}.`]
    : [`The user declined the suggested threads ${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}.`];
  return [...said, ...givenUp].join("\n");
}

function proposalStarts(state: WorkspaceState, input: Extract<ProposalInput, { type: "proposal.start" | "proposal.settled" }>): ProposalStep {
  switch (input.type) {
    /**
     * The user starts a suggestion, or every one here not already starting, as its coordinator would
     * have started it then, on the computer it is for. One that cannot start keeps its row and says
     * why. `place` is where an older phone's user picked to start one on another computer.
     */
    case "proposal.start": {
      const lead = state.threads.find((item) => item.id === input.taskId);
      if (!lead || !isCoordinator(lead)) return {};
      const waiting = targetedProposals(state, lead, input);
      /** Start all is every start in turn; a refusal among them is the one said back. */
      let step: ProposalStep = {};
      for (const proposal of waiting) {
        let started: ProposalStep = {};
        const { result: _joined, ...joined } = andThen(state, step, (next) => (started = proposal.place.computer ? startProposalElsewhere(next, lead.id, proposal.id, input.place) : startProposal(next, lead.id, proposal.id)));
        const result = started.result?.ok === false ? started.result : step.result;
        step = result ? { ...joined, result } : joined;
      }
      return step;
    }

    case "proposal.settled":
      return proposalSettled(state, input);
  }
}

/**
 * A start under a coordinator here landing on another computer, or failing to, which is a thread on
 * that computer now that tells the coordinator so itself once it shows up there. A start whose answer
 * was lost settles all the same once its thread shows up there; one Stop all caught on its way is let
 * go only once that computer said it started nothing, since one whose answer was lost may still land,
 * and is stopped then. A suggestion's failure is said on its row, to start again; any other start's
 * is answered to the thread that asked for it.
 */
function proposalSettled(state: WorkspaceState, input: Extract<ProposalInput, { type: "proposal.settled" }>): ProposalStep {
  const lead = state.threads.find((item) => item.id === input.taskId);
  if (input.threadId !== undefined) {
    const proposal = lead?.proposals?.find((item) => item.id === input.proposalId);
    const place = proposal?.place.computer?.id ?? caughtStartComputer(lead, input.proposalId);
    return { ...landedStep(state, input.taskId, input.proposalId, { id: input.threadId }, state.computers.paired.find((item) => item.id === place)), result: { ok: true, taskId: input.threadId } };
  }
  const message = input.message ?? "The thread did not start.";
  const carded = lead?.proposals?.some((item) => item.id === input.proposalId);
  const answer: Pick<ProposalStep, "result"> = carded ? {} : { result: startAnswer(state, input, message) };
  if (!lead || !catchesStart(lead, input.proposalId)) return { ...proposalFailure(state, input.taskId, input.proposalId, message), ...answer };
  const refused = input.refused ? [editThread(threadsOf<CoordinationThread>(state), lead.id, (item) => ({ caughtStarts: withoutCaughtStart(item, input.proposalId).caughtStarts }))] : [];
  return { edits: [...refused, proposalSettledIn(runsOf(state), input.proposalId)], ...answer };
}

/** What the thread that asked for a start hears when it failed, or its answer was lost: the thread, if it has shown up there all the same. */
function startAnswer(state: WorkspaceState, { taskId, proposalId, refused }: Extract<ProposalInput, { type: "proposal.settled" }>, message: string): WorkspaceCommandResult {
  if (refused) return { ok: false, message };
  for (const { state: holder } of state.computers.paired) {
    const landed = holder && remotelyLedThreads(holder.threads).find((thread) => thread.remoteLead!.threadId === taskId && thread.remoteLead!.proposalId === proposalId);
    if (landed) return { ok: true, taskId: landed.id };
  }
  return { ok: false, message: `${message} The thread may have started there all the same, so look for it with list_threads before starting it again.` };
}

/**
 * A start under a coordinator here having landed on `computer`, as that computer answered
 * or as the thread itself shows up there, whichever is first heard: its suggestion is gone, and a start
 * Stop all caught on its way is stopped as it lands. Its run is the thread's first, so one first
 * seen past a turn of its own is past stopping: a run going there now is someone's since, and is
 * left alone. Hearing it again changes nothing.
 */
export function proposalLanded(state: WorkspaceState, leadId: string, proposalId: string, landed: Pick<Thread, "id" | "runEndedAt">, computer: PairedComputer | undefined): WorkspaceTransition {
  return applied(state, landedStep(state, leadId, proposalId, landed, computer));
}

function landedStep(state: WorkspaceState, leadId: string, proposalId: string, landed: Pick<Thread, "id" | "runEndedAt">, computer: PairedComputer | undefined): ProposalStep {
  const threadId = landed.id;
  const lead = state.threads.find((item) => item.id === leadId);
  const carded = lead?.proposals?.some((item) => item.id === proposalId) === true;
  const caught = catchesStart(lead, proposalId);
  if (!carded && !caught && !state.elsewhereStarts.some((start) => start.id === proposalId)) return {};
  const uncarded = carded ? editThread(threadsOf<CoordinationThread>(state), leadId, (item) => ({ proposals: withoutProposals(item, new Set([proposalId])).proposals })) : threadsOf<CoordinationThread>(state);
  const started = proposalSettledIn(runsOf(state), proposalId);
  if (!caught) return { edits: [uncarded, started] };
  if (landed.runEndedAt !== undefined) return { edits: [editThread(uncarded, leadId, (item) => ({ caughtStarts: withoutCaughtStart(item, proposalId).caughtStarts })), started] };
  const cancel: AppCommand = { type: "run.cancel", taskId: threadId };
  const effects: WorkspaceEffect[] = computer && supportsComputerCommand(computer.capabilities, cancel) ? [{ type: "computer.forward", id: computer.id, inputs: [cancel] }] : [];
  return { edits: [editThread(uncarded, leadId, (item) => ({ caughtStarts: withStartLanded(item, proposalId, threadId).caughtStarts })), started], effects };
}

/**
 * One suggestion starting by the same rules as every start, under the coordinator that suggested it.
 * A refusal, from those rules or from the send itself, is said on the suggestion's row rather than
 * in the banner, and leaves it there to start again.
 */
function startProposal(state: WorkspaceState, leadId: string, proposalId: string): ProposalStep {
  return andThen(state, proposalFailure(state, leadId, proposalId, undefined), (retried) => {
    const lead = retried.threads.find((item) => item.id === leadId)!;
    const proposal = lead.proposals!.find((item) => item.id === proposalId)!;
    const send = proposalSend(proposal);
    const start = "error" in send ? send : newThreadSend(retried, lead, send, null);
    if ("error" in start || start.elsewhere) {
      const message = "error" in start ? start.error : "Its project is no longer on this computer.";
      return { ...proposalFailure(retried, leadId, proposalId, message), result: { ok: false, message } };
    }
    const sent = reduceSending(retried, start.command, { proposalId });
    if (failed(sent)) {
      /** What the send refused is said on the row, so the banner keeps what it showed. */
      const message = sent.refusal ?? (sent.result as Extract<typeof sent.result, { ok: false }>).message;
      const { refusal: _refused, error: _shown, clearsError: _cleared, ...kept } = sent;
      return andThen(retried, kept, (next) => ({ ...proposalFailure(next, leadId, proposalId, message), result: { ok: false, message } }));
    }
    /** Only a send that set a run on its way has anything left to finish starting. */
    const going = Object.values(afterward(retried, sent).pendingRuns).some((pending) => pending.coordination?.proposalId === proposalId);
    return going ? andThen(retried, sent, (next) => ({ edits: [proposalStartingIn(runsOf(next), proposalId)] })) : sent;
  });
}

/**
 * A thread a coordinator, or one under it, starts on a paired computer, in the project there it names
 * or the one matching its own. The thread that asked hears how it went, and nothing is left to show.
 */
function startElsewhere(state: WorkspaceState, { taskId, startId, computer: computerId, command }: Extract<ProposalInput, { type: "coordination.start-elsewhere" }>): ProposalStep {
  const refused = (message: string): ProposalStep => ({ result: { ok: false, message } });
  const caller = state.threads.find((item) => item.id === taskId);
  const lead = caller && (isCoordinator(caller) ? caller : coordinatorOf(state.threads, caller));
  if (!caller || !lead) return refused("This thread no longer works under a coordinator.");
  const computer = state.computers.paired.find((item) => item.id === computerId);
  const refusal = ledStartRefusal(computer);
  if (refusal || !computer) return refused(refusal ?? "That computer is no longer paired.");
  if (!computer.state) return refused(`${computer.name} has not sent its projects yet. Try again once it is connected.`);
  const start = newThreadSend(state, caller, command, computer);
  if ("error" in start) return refused(start.error);
  const placed = elsewherePlace(state, caller, computer, start.command);
  if ("error" in placed) return refused(placed.error);
  const send = ledSend(state, { lead, caller, computer, command: { ...start.command, ...placed.place }, startId });
  return "error" in send ? refused(send.error) : carriedStart(state, lead.id, computer, send, startId);
}

/**
 * A suggestion for a paired computer starting there, in the project it was suggested for. That
 * computer starts it only once however often it is asked. A computer whose line is down, or whose
 * build cannot take it, is refused, as is a project it no longer holds.
 */
function startProposalElsewhere(state: WorkspaceState, leadId: string, proposalId: string, chosen: { project: string; worktree: boolean } | undefined): ProposalStep {
  return andThen(state, proposalFailure(state, leadId, proposalId, undefined), (retried) => carriedProposal(retried, leadId, proposalId, chosen));
}

function carriedProposal(retried: WorkspaceState, leadId: string, proposalId: string, chosen: { project: string; worktree: boolean } | undefined): ProposalStep {
  const lead = retried.threads.find((item) => item.id === leadId)!;
  const proposal = lead.proposals!.find((item) => item.id === proposalId)!;
  const refused = (message: string): ProposalStep => ({ ...proposalFailure(retried, leadId, proposalId, message), result: { ok: false, message } });
  const computer = retried.computers.paired.find((item) => item.id === proposal.place.computer!.id);
  const refusal = ledStartRefusal(computer);
  if (refusal || !computer) return refused(refusal ?? "That computer is no longer paired.");
  const project = chosen?.project ?? proposal.place.project;
  if (!project || !computer.state?.projects.some((item) => item.id === project)) return refused(`That folder is no longer on ${computer.name}.`);
  /** One an earlier build held for a thread under the coordinator starts as that thread's own. */
  const caller = proposal.from === undefined ? lead : retried.threads.find((item) => item.id === proposal.from && coordinatorOf(retried.threads, item) === lead);
  if (!caller) return refused(ASKER_GONE);
  const asked = proposalSend({ ...proposal, place: { ...proposal.place, project, worktree: chosen?.worktree ?? proposal.place.worktree === true } });
  const start = "error" in asked ? asked : newThreadSend(retried, caller, asked, computer);
  if ("error" in start) return refused(start.error);
  const send = ledSend(retried, { lead, caller, computer, command: start.command, startId: proposalId });
  if ("error" in send) return refused(send.error);
  /** Started again, it is the user's to start, whatever an earlier Stop all caught of it. */
  const carried: ProposalStep = { edits: [editThread(threadsOf<CoordinationThread>(retried), leadId, (item) => {
    const started = withProposalCarried(withoutCaughtStart(item, proposalId), proposalId);
    return { proposals: started.proposals, caughtStarts: started.caughtStarts };
  }), proposalStartingIn(runsOf(retried), proposalId)] };
  return andThen(retried, carried, (next) => carriedStart(next, leadId, computer, send, proposalId));
}

/**
 * The send that starts `command` on a paired computer as the coordinator would have started it here:
 * with its name, brief, the coordinator's memory as it stands, and the coordinator it works under,
 * signed by the thread that asked. A computer whose build cannot take it is refused.
 */
function ledSend(state: WorkspaceState, { lead, caller, computer, command, startId }: { lead: Thread; caller: Thread; computer: PairedComputer; command: NewThreadSend; startId: string }): NewThreadSend | { error: string } {
  const name = state.computers.name || "another computer";
  const memory = memoryPrompt(lead.memory);
  const send = sendFor(computer, {
    type: "task.send",
    text: command.text ?? "",
    ...(command.project === undefined ? {} : { project: command.project }),
    worktree: command.worktree === true,
    ...(command.model ? { model: command.model } : {}),
    ...(command.engine ? { engine: command.engine } : {}),
    ...(command.effort ? { effort: command.effort } : {}),
    ...(command.role ? { role: command.role } : {}),
    ...(command.brief ? { brief: command.brief } : {}),
    ...(command.title ? { title: command.title } : {}),
    ...(memory ? { memory } : {}),
    lead: { threadId: lead.id, title: lead.title, computer: name, proposalId: startId },
    sender: { threadId: caller.id, title: caller.title, computer: name },
  });
  return supportsComputerCommand(computer.capabilities, send) ? send : { error: `Update AI Coding Tool on ${computer.name} to run threads there.` };
}

/** A start under a coordinator on its way to `computer`, which Stop all catches until it lands. */
function carriedStart(state: WorkspaceState, leadId: string, computer: PairedComputer, send: NewThreadSend, id: string): ProposalStep {
  return {
    edits: [elsewhereStartingIn(runsOf(state), { id, leadId, computerId: computer.id })],
    effects: [{ type: "computer.forward", id: computer.id, inputs: [send], proposal: { taskId: leadId, proposalId: id } }],
  };
}

/**
 * A suggestion's start failing, with why, or a new start clearing that. Either way it is no longer
 * starting, which only the thread it becomes ends otherwise.
 */
export function proposalFailure(state: WorkspaceState, leadId: string, proposalId: string, error: string | undefined): ProposalStep {
  const lead = state.threads.find((item) => item.id === leadId);
  const marked = lead && withProposalError(lead, proposalId, error);
  const settledIn = proposalSettledIn(runsOf(state), proposalId);
  return { edits: marked === lead ? [settledIn] : [editThread(threadsOf<CoordinationThread>(state), leadId, () => ({ proposals: marked!.proposals })), settledIn] };
}

/** A suggestion no longer starting, whether it started, failed, or was stopped. */
export function withoutStarting(state: WorkspaceState, proposalId: string): WorkspaceState {
  return afterward(state, { edits: [proposalSettledIn(runsOf(state), proposalId)] });
}

/**
 * The suggestions a start or a dismissal is for: the one named, else those of `proposalIds`, as Start
 * all and Dismiss all name the ones on screen, else every one. One already starting is past either.
 */
function targetedProposals(state: WorkspaceState, lead: Thread, { proposalId, proposalIds }: { proposalId?: string; proposalIds?: string[] }): ThreadProposal[] {
  const named = proposalIds && new Set(proposalIds);
  return (lead.proposals ?? []).filter((proposal) => (proposalId !== undefined ? proposal.id === proposalId : !named || named.has(proposal.id)) && !state.startingProposals.includes(proposal.id));
}
