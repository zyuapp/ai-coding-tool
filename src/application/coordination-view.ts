/** What a coordinator's Overview, cards and Needs-you card show of it and its threads, each object held while nothing it shows moves. */
import type { WorkspaceState } from "./workspace-state.js";
import type { ApprovalView } from "./thread-run-state.js";
import { threadHostOf, type ThreadHost } from "./computers.js";
import type { PairedComputer } from "./state/computers.js";
import { coordinationMembers, memberActivity, waitingLine, type CoordinationMember } from "./coordination.js";
import { checkoutAnswer, coordinatedThreadStatus, GROUP_OF, isBygone, isOver, nextSteps, ownPullRequest, type CoordinatedThreadStanding, type OwnPullRequest, type StandingActivity } from "./coordinated-thread-status.js";
import { coordinationDecisions, coordinatorOf, isCoordinator, openDecisions, remoteLeadOf, threadModelOf, usersDecisions, waitingOnUser, type Decision, type MemoryNote, type NextStep, type OverviewGroup, type ThreadBrief, type ThreadModelChoice, type ThreadProposal, type WaitingOnUser } from "../domain/coordination.js";
import { isHome } from "../domain/home.js";
import { threadCreatedAt, type Thread } from "../domain/thread.js";
import { currentModel, type AgentEngine } from "../domain/agent-engine.js";
import { catalogOf } from "./state/engines.js";
import type { Project } from "../domain/project.js";
import type { AppCommand } from "../contracts/commands.js";

/** One thread under a coordinator as its Overview row and its card in the coordinator's conversation show it. */
export type CoordinatedThreadView = CoordinatedThreadStanding & {
  pullRequest: OwnPullRequest | null;
  steps: readonly NextStep[];
  /** When a thread the coordinator started began; null for one moved under it by hand or started by another of its threads. */
  startedAt: number | null;
  /** The paired computer holding the thread, or null for one of this computer's own. */
  host: ThreadHost | null;
  /** Working as the computer holding it last said, that computer being out of reach now. */
  lastHeard: boolean;
};

/** A thread the coordinator started, and when, which is where its card sits in the coordinator's conversation. */
export type ThreadStart = { id: string; at: number };

export type CoordinationDecisionView = {
  thread: Thread;
  decision: Decision;
};

export type CoordinationApprovalView = {
  thread: Thread;
  approval: ApprovalView;
};

/** A thread the coordinator suggested, whether the user's start of it is on its way, and the paired computer it is for, or null for this one. */
export type ProposalView = { proposal: ThreadProposal; starting: boolean; computer: ThreadHost | null };

/** What a coordinator keeps, as its Overview shows it. */
export type CoordinatorMemoryView = {
  purpose: string | null;
  notes: readonly MemoryNote[];
};

/** What a coordinator and the threads under it have spent, most first, and how much of it was its own. */
export type CoordinationUsage = {
  total: number;
  coordinator: number;
  /** Each spend under the engine and the name its model now goes by; a thread on a paired computer may name one this build does not know. */
  byModel: readonly { engine: AgentEngine; model: string; tokens: number }[];
  /** The threads under it that spent anything; the coordinator's own share is `coordinator`. */
  byThread: readonly { thread: Thread; computer: PairedComputer | null; tokens: number }[];
};

/**
 * What a coordinator and every thread under it spent, resolved ones too, or null before any of them
 * has spent anything. Threads archived out from under it no longer count.
 */
export function coordinationUsage(members: readonly CoordinationMember[], lead: Thread): CoordinationUsage | null {
  const byModel = new Map<string, { engine: AgentEngine; model: string; tokens: number }>();
  const spent = (thread: Thread) => {
    let tokens = 0;
    for (const [recorded, count] of Object.entries(thread.usage ?? {}) as [string, number][]) {
      const model = currentModel(recorded) as string;
      const key = `${thread.engine}\u0000${model}`;
      const entry = byModel.get(key);
      if (entry) entry.tokens += count;
      else byModel.set(key, { engine: thread.engine, model, tokens: count });
      tokens += count;
    }
    return tokens;
  };
  const coordinator = spent(lead);
  const byThread = members.flatMap(({ thread, computer }) => {
    const tokens = spent(thread);
    return tokens ? [{ thread, computer, tokens }] : [];
  });
  const total = byThread.reduce((sum, { tokens }) => sum + tokens, coordinator);
  if (!total) return null;
  return { total, coordinator, byModel: mostFirst([...byModel.values()].filter(({ tokens }) => tokens)), byThread: mostFirst(byThread) };
}

function mostFirst<Entry extends { tokens: number }>(entries: Entry[]): Entry[] {
  return entries.sort((left, right) => right.tokens - left.tokens);
}

/**
 * The usage held before while every count, and every thread's name, is the same, so its section draws
 * nothing anew. The threads it holds may be older objects, which is fine: it reads only their id and title.
 */
function sameUsage(before: CoordinationUsage | null | undefined, next: CoordinationUsage | null): CoordinationUsage | null {
  if (!before || !next) return next;
  const same = before.total === next.total && before.coordinator === next.coordinator
    && before.byModel.length === next.byModel.length && before.byModel.every((entry, index) => entry.engine === next.byModel[index]!.engine && entry.model === next.byModel[index]!.model && entry.tokens === next.byModel[index]!.tokens)
    && before.byThread.length === next.byThread.length && before.byThread.every((entry, index) => {
      const other = next.byThread[index]!;
      return entry.thread.id === other.thread.id && entry.thread.title === other.thread.title && entry.computer === other.computer && entry.tokens === other.tokens;
    });
  return same ? before : next;
}

/**
 * What the open thread shows: a coordinator its threads, their approvals and open decisions, what
 * they run on and its memory; a thread its coordinator and brief.
 */
export type CoordinationView = CoordinationParts & (
  | { coordinator: true; threadModel: ThreadModelChoice | null; memory: CoordinatorMemoryView }
  | { coordinator: false; threadModel: null; memory: null }
);

type CoordinationParts = {
  members: readonly CoordinatedThreadView[];
  /** The threads it started, oldest first. */
  starts: readonly ThreadStart[];
  /** Tool approvals it and its threads are waiting on, answered beside its decisions. */
  approvals: CoordinationApprovalView[];
  decisions: CoordinationDecisionView[];
  /** Threads it suggested that wait for the user to start or dismiss them. */
  proposals: readonly ProposalView[];
  /** On a coordinator, what it and its threads have spent; null before anything was counted, and on any other thread. */
  usage: CoordinationUsage | null;
  lead: Thread | null;
  /**
   * The coordinator on another computer the thread works under, as that computer named it, with its
   * id when a paired computer here holds it to go to; null on any other thread.
   */
  remoteLead: { title: string; computer: string; threadId: string | null } | null;
  brief: ThreadBrief | null;
  /** On a coordinator, what its Needs-you card holds waiting on the user, as its row in the sidebar counts it. */
  waiting: WaitingOnUser | null;
  /** On a thread under a coordinator, what of its own waits on the user, in the sidebar's words; null when nothing does. */
  asking: string | null;
};

const NO_COORDINATION: CoordinationView = { coordinator: false, threadModel: null, memory: null, members: [], starts: [], approvals: [], decisions: [], proposals: [], usage: null, lead: null, remoteLead: null, brief: null, waiting: null, asking: null };

const NO_NOTES: readonly MemoryNote[] = [];

const NO_PROPOSALS: readonly ProposalView[] = [];

/**
 * What the open thread shows. `previous` is the view last made, whose objects are handed back for
 * every thread under the coordinator whose view is unchanged, so its row and card draw nothing anew.
 * A thread on a paired computer stands, and waits on approvals, as that computer last said.
 */
export function coordinationView(
  state: Pick<WorkspaceState, "threads" | "computers" | "projects" | "worktrees" | "memberPullRequests" | "startingProposals" | "engineStatus">,
  thread: Thread | undefined,
  activity: StandingActivity,
  approvalOf: (threadId: string) => ApprovalView | undefined = () => undefined,
  previous?: CoordinationView,
): CoordinationView {
  const { threads } = state;
  if (!thread) return NO_COORDINATION;
  if (isCoordinator(thread)) {
    const held = new Map(previous?.members.map((view) => [view.thread.id, view]));
    const coordinated = coordinationMembers(state, thread.id);
    const members = sameItems(previous?.members, coordinated.map((member) => memberView(state, thread, member, activity, held.get(member.thread.id))));
    const starts = sameStarts(previous?.starts, members.flatMap(({ thread: member, status, startedAt }) => startedAt === null || isBygone(thread, member, status) ? [] : [{ id: member.id, at: startedAt }]).sort((left, right) => left.at - right.at));
    const own = approvalOf(thread.id);
    const approvals = [
      ...(own ? [{ thread, approval: own }] : []),
      ...members.flatMap(({ thread: member, status }, index) => {
        const approval = status === "approval" ? memberApproval(coordinated[index]!, approvalOf) : undefined;
        return approval ? [{ thread: member, approval }] : [];
      }),
    ];
    const decisions = coordinationDecisions(thread, coordinated.map((member) => member.thread));
    const memory = { purpose: thread.memory?.purpose ?? null, notes: thread.memory?.notes ?? NO_NOTES };
    const proposals = proposalViews(previous?.proposals, thread.proposals ?? [], state.startingProposals, state.computers.paired);
    const usage = sameUsage(previous?.usage, coordinationUsage(coordinated, thread));
    const waiting = sameWaiting(previous?.waiting, waitingOnUser(thread, coordinated.map((member) => member.thread), state.startingProposals));
    return { ...NO_COORDINATION, coordinator: true, threadModel: threadModelOf(catalogOf(state), thread) ?? null, memory, members, starts, approvals, decisions, proposals, usage, brief: thread.brief ?? null, waiting };
  }
  const lead = coordinatorOf(threads, thread) ?? null;
  const remote = lead ? undefined : remoteLeadOf(thread);
  /** A thread that left its coordinator with a decision still open is where that decision is answered now, and one of Home's has its own page to answer it on too. */
  const asked = isHome(lead ?? undefined) ? usersDecisions(thread, lead!) : lead || remote ? [] : openDecisions(thread);
  const decisions = asked.map((decision) => ({ thread, decision }));
  if (!lead && !remote && !thread.brief && !decisions.length) return NO_COORDINATION;
  const remoteLead = remote ? { title: remote.title, computer: remote.computer, threadId: state.computers.paired.some((computer) => computer.state?.threads.some((item) => item.id === remote.threadId)) ? remote.threadId : null } : null;
  const asking = lead || remote ? waitingLine(waitingOnUser(thread, [], state.startingProposals, lead ?? undefined)) : null;
  return { ...NO_COORDINATION, lead, remoteLead, decisions, brief: thread.brief ?? null, asking };
}

/**
 * The threads one page of Home shows: those that began while it was going and, on `today`, any from
 * before that is still going or waiting on the user.
 */
export function startsWithin({ starts, members }: Pick<CoordinationView, "starts" | "members">, { from, until }: { from: number; until: number }, today: boolean): readonly ThreadStart[] {
  const standing = new Set(today ? members.flatMap(({ thread, status }) => isOver(status) ? [] : [thread.id]) : []);
  const within = starts.filter((start) => (start.at >= from && start.at < until) || standing.has(start.id));
  return within.length === starts.length ? starts : within;
}

/** The notes Home saved itself in what was said since `began` and before `until`, oldest first. */
export function notesTold(began: number | undefined, memory: Thread["memory"], until = Infinity): readonly MemoryNote[] {
  const told = began === undefined ? [] : memory?.notes.filter((note) => note.told && note.told.at >= began && note.told.at < until) ?? [];
  return told.length ? told.sort((left, right) => left.told!.at - right.told!.at) : NO_NOTES;
}

/** What takes back a note Home saved: the note as it was before, or no note at all. */
export function undoNote(taskId: string, { id, told }: MemoryNote): AppCommand {
  return told?.was === undefined ? { type: "memory.forget", taskId, noteId: id } : { type: "memory.edit", taskId, noteId: id, text: told.was };
}

/** The count last made while it has not moved, so the badge reading it draws nothing anew. */
function sameWaiting(before: WaitingOnUser | null | undefined, next: WaitingOnUser): WaitingOnUser {
  return before && before.decisions === next.decisions && before.suggestions === next.suggestions && before.blocked === next.blocked && before.failed === next.failed ? before : next;
}

/** The approval a thread under a coordinator waits on, read on the computer that holds it. */
function memberApproval(member: CoordinationMember, approvalOf: (threadId: string) => ApprovalView | undefined): ApprovalView | undefined {
  if (!member.computer) return approvalOf(member.thread.id);
  const run = member.holder.activeRuns[member.thread.id];
  return run?.status === "awaiting-approval" ? member.holder.approvals[run.runId] : undefined;
}

/** A thread's view, or the one held for it when nothing it shows has changed. */
function memberView(state: Pick<WorkspaceState, "projects" | "worktrees" | "memberPullRequests">, lead: Thread, member: CoordinationMember, own: StandingActivity, held: CoordinatedThreadView | undefined): CoordinatedThreadView {
  const { thread } = member;
  const { status, summary } = coordinatedThreadStatus(thread, memberActivity(member, own), lead);
  /** What GitHub said of its checkout is known where the checkout is. */
  const steps = nextSteps(thread, status, checkoutAnswer(member.computer ? member.holder : state, thread));
  const host = member.computer ? threadHostOf(member.computer) : null;
  /** The pull request and the start are read off the thread, so the same thread has the same ones. */
  if (held?.thread === thread && held.status === status && held.summary === summary && sameItems(held.steps, steps) === held.steps && sameHost(held.host, host)) return held;
  return { thread, status, summary, pullRequest: ownPullRequest(thread), steps, startedAt: thread.brief ? threadCreatedAt(thread) : null, host, lastHeard: (status === "working" || status === "monitoring") && Boolean(host?.offline) };
}

function sameHost(before: ThreadHost | null, next: ThreadHost | null): boolean {
  return before === next || Boolean(before && next && before.id === next.id && before.name === next.name && before.offline === next.offline && before.reconnecting === next.reconnecting);
}

/** Each suggestion's view, the one held before while neither it, whether it is starting, nor the computer it is for changed. */
function proposalViews(before: readonly ProposalView[] | undefined, proposals: readonly ThreadProposal[], starting: readonly string[], paired: readonly PairedComputer[]): readonly ProposalView[] {
  if (!proposals.length) return NO_PROPOSALS;
  const held = new Map(before?.map((view) => [view.proposal, view]));
  return sameItems(before, proposals.map((proposal) => {
    const view = held.get(proposal);
    const isStarting = starting.includes(proposal.id);
    const computer = proposalHost(proposal, paired);
    return view && view.starting === isStarting && sameHost(view.computer, computer) ? view : { proposal, starting: isStarting, computer };
  }));
}

function proposalHost({ place }: ThreadProposal, paired: readonly PairedComputer[]): ThreadHost | null {
  if (!place.computer) return null;
  return threadHostOf(paired.find((item) => item.id === place.computer!.id) ?? { ...place.computer, status: "offline" });
}

/** The list held before when it holds the same items in the same order, else the new one. */
function sameItems<Item>(before: readonly Item[] | undefined, next: readonly Item[]): readonly Item[] {
  return before && before.length === next.length && before.every((item, index) => item === next[index]) ? before : next;
}

function sameStarts(before: readonly ThreadStart[] | undefined, next: ThreadStart[]): readonly ThreadStart[] {
  return before && before.length === next.length && before.every((start, index) => start.id === next[index]!.id && start.at === next[index]!.at) ? before : next;
}

export function overviewGroups(members: readonly CoordinatedThreadView[]): Record<OverviewGroup, CoordinatedThreadView[]> {
  const groups: Record<OverviewGroup, CoordinatedThreadView[]> = { needs: [], review: [], working: [], done: [], resolved: [] };
  for (const member of members) groups[GROUP_OF[member.status]].push(member);
  return groups;
}
