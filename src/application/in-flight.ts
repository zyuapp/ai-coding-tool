/** What Home lists as going on now: every thread working or stopped on the user, on every computer in reach, whoever started it. */
import { projectName, type Project } from "../domain/project.js";
import type { Thread } from "../domain/thread.js";
import { coordinatedThreadIds, leadIdOf, threadsByCoordinator, waitingOnUser } from "../domain/coordination.js";
import { isHome } from "../domain/home.js";
import { coordinatedThreadStatus, type CoordinatedThreadStatus } from "./coordinated-thread-status.js";
import { threadActivity, threadLists, type ThreadActivity } from "./thread-activity.js";
import { orderThreads, recentFirst } from "./thread-order.js";
import type { WorkspaceState } from "./workspace-state.js";

/** Where a listed thread stands: the first three wait on the user. */
export type InFlightStatus = Extract<CoordinatedThreadStatus, "approval" | "asking" | "blocked" | "working" | "monitoring"> | "paused";

export type InFlightThread = {
  id: string;
  title: string;
  status: InFlightStatus;
  project: string | null;
  /** The paired computer holding it, or null for one of this computer's own. */
  computer: string | null;
};

const WAITING: ReadonlySet<InFlightStatus> = new Set(["approval", "asking", "blocked"]);

/** One computer's threads, with what is asked of the user there. */
type Holder = { threads: Thread[]; projects: Map<string, Project>; activity: ThreadActivity; questioned: ReadonlySet<string>; computer: string | null };

/** Threads whose run has stopped on a question. One that works on while it asks is still working. */
export function questionedThreads(state: Pick<WorkspaceState, "activeRuns">): Set<string> {
  return new Set(Object.values(state.activeRuns).flatMap((run) => run.questions?.some((question) => question.blocking) ? [run.taskId] : []));
}

function holderOf(state: WorkspaceState, computer: string | null): Holder {
  return {
    threads: threadLists(state).visibleThreads,
    projects: new Map(state.projects.map((project) => [project.id, project])),
    activity: threadActivity(state),
    questioned: questionedThreads(state),
    computer,
  };
}

/**
 * Those waiting on the user first, newest first as Priority has them, then the rest where the user
 * put them, as Running does. The rows are the sidebar's, whatever it is narrowed to: a coordinator's
 * speaks for its threads, and side chats, archived and snoozed threads and every computer's Home have
 * none. A computer out of reach claims nothing, as nobody knows what its threads do now.
 */
export function inFlightThreads(state: WorkspaceState): InFlightThread[] {
  const reachable = state.computers.paired.flatMap((computer) => computer.status === "connected" && computer.state ? [{ name: computer.name, state: computer.state }] : []);
  const holders = [holderOf(state, null), ...reachable.map((computer) => holderOf(computer.state, computer.name))];
  const homes = new Map([state, ...reachable.map((computer) => computer.state)].flatMap(({ threads }) => threads.filter(isHome)).map((home) => [home.id, home]));
  const holding = new Map(holders.flatMap((holder) => holder.threads.map((thread) => [thread.id, holder] as const)));
  const threads = holders.flatMap((holder) => holder.threads);
  const members = coordinatedThreadIds(threads);
  const led = threadsByCoordinator(threads);
  const waiting: Thread[] = [];
  const going: Thread[] = [];
  const statuses = new Map<string, InFlightStatus>();
  for (const thread of threads) {
    if (members.has(thread.id) || thread.snoozedUntil !== undefined) continue;
    const status = statusOf(thread, led.get(thread.id) ?? [], homes.get(leadIdOf(thread) ?? ""), holding);
    if (!status) continue;
    statuses.set(thread.id, status);
    (WAITING.has(status) ? waiting : going).push(thread);
  }
  return [...recentFirst(waiting), ...orderThreads(going)].map((thread) => {
    const { projects, computer } = holding.get(thread.id)!;
    const project = thread.projectId === undefined ? undefined : projects.get(thread.projectId);
    return { id: thread.id, title: thread.title, status: statuses.get(thread.id)!, project: project ? projectName(project) : null, computer };
  });
}

/** Suggestions and failures wait on the user too, but nothing is held up by them, so Priority alone shows those. */
function statusOf(thread: Thread, led: readonly Thread[], home: Thread | undefined, holding: ReadonlyMap<string, Holder>): InFlightStatus | null {
  const group = [thread, ...led].map((item) => ({ id: item.id, holder: holding.get(item.id)! }));
  const { activity } = holding.get(thread.id)!;
  if (group.some(({ id, holder }) => holder.activity.blocked.has(id))) return "approval";
  if (group.some(({ id, holder }) => holder.questioned.has(id))) return "asking";
  if (home) {
    const { status } = coordinatedThreadStatus(thread, activity, home);
    if (status === "asking" || status === "blocked") return status;
  } else {
    const { decisions, blocked } = waitingOnUser(thread, led, []);
    if (decisions || blocked) return "asking";
  }
  if (activity.paused.has(thread.id)) return activity.working.has(thread.id) ? "paused" : null;
  if (group.some(({ id, holder }) => holder.activity.working.has(id))) return "working";
  return group.some(({ id, holder }) => holder.activity.ranked.has(id)) ? "monitoring" : null;
}
