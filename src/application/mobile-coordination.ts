/** What a phone draws of a coordinator and the threads under it, read off the same view the desktop's Overview is. */
import type { MobileBrief, MobileCoordination, MobileMember, MobilePlace } from "../contracts/mobile-coordination.js";
import { deliveryLabel, isCoordinator, MAX_MEMORY_NOTES, nextStepOf, type ThreadBrief } from "../domain/coordination.js";
import type { Thread } from "../domain/thread.js";
import { worktreeName, type Worktree } from "../domain/worktree.js";
import { canResolve, coordinationStatusLine, GROUP_OF, pullRequestLine, type OwnPullRequest } from "./coordinated-thread-status.js";
import type { CoordinatedThreadView, CoordinationView } from "./coordination-view.js";
import type { MemberWorktree } from "./member-worktrees.js";
import type { WorkspaceState } from "./workspace-state.js";

const NO_MEMBERS: MobileMember[] = [];

/** The threads working under the open thread, in the desktop's order, when it is a coordinator. */
export function projectMembers(state: Pick<WorkspaceState, "worktrees" | "computers">, { members, starts }: CoordinationView): MobileMember[] {
  if (!members.length) return NO_MEMBERS;
  const startedAt = new Map(starts.map((start) => [start.id, start.at]));
  return members.map((member) => projectMember(state, member, startedAt.get(member.thread.id)));
}

function projectMember(state: Pick<WorkspaceState, "worktrees" | "computers">, { thread, status, summary, host, lastHeard, pullRequest, steps }: CoordinatedThreadView, startedAt: number | undefined): MobileMember {
  const worktree = thread.worktreeId ? worktreesOf(state, host?.id).find((item) => item.id === thread.worktreeId) : undefined;
  /** Its pull request is drawn on a line of its own, so a summary that only repeats it goes. */
  const said = pullRequest && (status === "needs-work" || status === "review") ? null : summary;
  return {
    id: thread.id,
    title: thread.title || "Untitled thread",
    status: status === "approval" ? "awaiting-approval" : status === "working" ? "running" : "idle",
    ...(host ? { computer: host.name, online: !host.offline && !host.reconnecting } : {}),
    group: GROUP_OF[status],
    line: coordinationStatusLine(status, said, lastHeard),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(status === "blocked" || status === "failed" ? { stuck: true as const } : {}),
    engine: thread.engine,
    ...(thread.worktreeId ? { worktree: worktree ? worktreeName(worktree) : "a worktree" } : {}),
    ...(canResolve(status) ? { resolvable: true as const } : {}),
    ...(steps.length ? { steps: steps.map((id) => ({ id, label: nextStepOf(id).label })) } : {}),
    ...(pullRequest ? { pullRequest: projectPullRequest(pullRequest) } : {}),
  };
}

function worktreesOf(state: Pick<WorkspaceState, "worktrees" | "computers">, computerId: string | undefined): readonly Worktree[] {
  return computerId === undefined ? state.worktrees : state.computers.paired.find((computer) => computer.id === computerId)?.state?.worktrees ?? [];
}

function projectPullRequest(pullRequest: OwnPullRequest) {
  const { number, url, title, state } = pullRequest;
  return { number, url, title, state, line: pullRequestLine(pullRequest) };
}

/** What the open thread keeps as a coordinator, or null when it is none. */
export function projectCoordination(thread: Thread, view: CoordinationView, worktrees: readonly MemberWorktree[]): MobileCoordination | null {
  if (!isCoordinator(thread) || !view.coordinator) return null;
  const { threadModel, memory, usage } = view;
  return {
    muted: thread.muted === true,
    runsOn: threadModel ? { ...(threadModel.engine ? { engine: threadModel.engine } : {}), model: threadModel.model, ...(threadModel.effort ? { effort: threadModel.effort } : {}) } : null,
    purpose: memory.purpose,
    notes: memory.notes.map(({ id, text }) => ({ id, text })),
    full: memory.notes.length >= MAX_MEMORY_NOTES,
    usage: usage && {
      total: usage.total,
      own: usage.coordinator,
      models: usage.byModel.map(({ engine, model, tokens }) => ({ engine, model, tokens })),
      threads: usage.byThread.map(({ thread: member, tokens }) => ({ id: member.id, title: member.title || "Untitled thread", tokens })),
    },
    worktrees: worktrees.map(({ id, name, branch, threads, busy, deleting }) => ({ id, name, branch, threads: threads.map((member) => member.title || "Untitled thread"), busy, deleting })),
  };
}

/** Whose thread the open one is and what it was handed, or null for one no coordinator did. */
export function projectPlace({ lead, remoteLead, asking, brief }: CoordinationView): MobilePlace | null {
  if (!lead && !remoteLead && !brief) return null;
  return {
    lead: lead ? { id: lead.id, title: lead.title || "Untitled thread" } : remoteLead ? { id: remoteLead.threadId, title: remoteLead.title, computer: remoteLead.computer } : null,
    asking,
    brief: brief ? projectBrief(brief) : null,
  };
}

export function projectBrief({ intent, doneWhen, delivers }: ThreadBrief): MobileBrief {
  return { intent, doneWhen, delivers: deliveryLabel(delivers) };
}
