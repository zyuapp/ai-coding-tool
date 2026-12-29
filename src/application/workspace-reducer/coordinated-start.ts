/** What a run starting under a coordinator, or a coordinator's own, adds to the start every run makes. */
import { now } from "./shared.js";
import { withoutStarting } from "./proposals.js";
import { briefPrompt, coordinationNote, coordinatorPrompt } from "../coordination-messages.js";
import { dueNotes } from "../coordination.js";
import type { PendingRun, WorkspaceState } from "../workspace-state.js";
import { asCoordinator, isCoordinator, withCoordinationNote, withMemoryHeard, withoutCoordinationNotes, withoutProposals } from "../../domain/coordination.js";
import type { Thread } from "../../domain/thread.js";
import { catalogOf } from "../state/engines.js";

/** A thread as its run starts under a coordinator, what it is told first, and what the run is sent. */
type CoordinatedStart = { thread: Thread; prompt: string };

/**
 * A thread `located` in the checkout its run starts in, as coordination leaves it. A new thread a
 * coordinator starts works under it from its first run, and so does one a coordinator on another
 * computer starts here. One whose coordinator was archived or lost its role on the way still names
 * it, as the threads already under it do, so it is back under it with them. A new coordinator's
 * threads run on what it runs on itself until the user picks otherwise. A coordinator's run hears
 * everything its threads said since the last one, short of what is still held or was said in a run
 * still working, and reads its memory whenever its session has yet to. A message is more work for a thread, so one that was resolved is open again.
 */
export function coordinatedStart(state: WorkspaceState, pending: PendingRun, located: Thread, existing: Thread | undefined): CoordinatedStart {
  const lead = existing || pending.role === "coordinator" ? undefined : state.threads.find((item) => item.id === pending.coordination?.coordinatorId);
  const remoteLead = existing || pending.role === "coordinator" ? undefined : pending.coordination?.lead;
  const opened = !existing && pending.role === "coordinator" ? asCoordinator(catalogOf(state), located) : located;
  const joined = lead ? { ...opened, parentId: lead.id } : remoteLead ? { ...opened, remoteLead } : opened;
  const coordinating = isCoordinator(joined);
  /**
   * Any coordinator session that starts over history reads the seed, so one whose last session failed
   * before naming itself, or was dropped, still knows what came before and where read_thread finds it.
   */
  const fresh = coordinating && joined.continuation === undefined && (joined.messages.length > 0 || joined.historySummary !== undefined);
  /** News of threads that are not its own leaves what it holds of its own for later. */
  const news = pending.messageOrigin?.kind === "coordination" && pending.messageOrigin.news === true;
  const heard = !coordinating || !joined.coordinationNotes ? [] : [...pending.coordination?.notes ?? [], ...news && !fresh ? [] : dueNotes(state, joined, now()).map((note) => note.id)];
  const told = heard.length ? withoutCoordinationNotes(joined, new Set(heard)) : joined;
  const { resolvedAt: _reopened, ...thread } = coordinating ? withMemoryHeard(told) : told;
  /** A thread starting under a coordinator reads the brief it was handed and the memory it was started with. */
  const standing = joined !== opened ? briefPrompt(pending.coordination?.brief, pending.coordination?.memory) : briefPrompt(pending.coordination?.brief);
  const sent = `${pending.prompt}${standing ? `\n\n${standing}` : ""}`;
  return {
    thread,
    prompt: coordinating ? coordinatorPrompt(state, joined, sent, { carried: pending.coordination?.notes, fresh, news }) : sent,
  };
}

/** A suggestion the user started is `thread` now, which its coordinator hears without being woken by it. */
export function withSuggestionStarted(state: WorkspaceState, pending: PendingRun, existing: Thread | undefined, threads: Thread[], thread: Thread): Pick<WorkspaceState, "threads" | "startingProposals"> {
  const proposalId = existing ? undefined : pending.coordination?.proposalId;
  if (!proposalId) return { threads, startingProposals: state.startingProposals };
  const leadId = pending.coordination?.coordinatorId;
  return {
    threads: threads.map((item) => item.id === leadId ? suggestionHeard(item, proposalId, thread) : item),
    startingProposals: withoutStarting(state, proposalId).startingProposals,
  };
}

function suggestionHeard(lead: Thread, proposalId: string, thread: Thread): Thread {
  const proposal = lead.proposals?.find((item) => item.id === proposalId);
  const settledLead = withoutProposals(lead, new Set([proposalId]));
  if (!proposal || !isCoordinator(lead)) return settledLead;
  return withCoordinationNote(settledLead, coordinationNote(thread.id, `The user started your suggested thread "${proposal.title}" [${thread.id}].`, now(), { quiet: true }));
}
