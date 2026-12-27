/** What the window shows of Home: its row at the top of the sidebar, and the page it opens on. */
import { coordinatorRoster, waitingLine, type RosterActivity } from "./coordination.js";
import { coordinatedThreadStatus, isBygone, type StandingActivity } from "./coordinated-thread-status.js";
import type { WorkspaceState } from "./workspace-state.js";
import { hasUnreadAttention, MEMBER_BLOCKED_LABEL } from "../domain/attention.js";
import { isHome } from "../domain/home.js";

export type HomeView = {
  id: string;
  /** Its row's second line: what needs the user, else how its threads stand. */
  line: string;
  /** Something of Home's or its threads' waits on the user. */
  asking: boolean;
  /** Home's own turn is going. */
  working: boolean;
  /** Home said something the user has not seen. */
  unread: boolean;
  /** How many of its threads are working. */
  running: number;
  /** The conversation the last fresh start put away can still come back. */
  undoable: boolean;
};

/** Home as the window shows it, or null before the workspace has one. */
export function homeView(state: Pick<WorkspaceState, "threads" | "computers" | "startingProposals">, activity: RosterActivity & StandingActivity): HomeView | null {
  const home = state.threads.find(isHome);
  if (!home) return null;
  const { members, waiting, blocked: memberBlocked } = coordinatorRoster(state, home, activity);
  const blocked = memberBlocked || activity.blocked.has(home.id);
  const asked = waitingLine(waiting) !== null;
  const running = members.filter((member) => member.working).length;
  const working = activity.working.has(home.id);
  /** A finished thread counts until the user has read it, as its own row's dot does. */
  const done = members.filter(({ thread, ...member }) => !member.working && !member.blocked && hasUnreadAttention(thread) && !isBygone(home, thread, coordinatedThreadStatus(thread, activity, home).status)).length;
  return {
    id: home.id,
    line: activity.blocked.has(home.id) ? "Needs your approval" : memberBlocked ? MEMBER_BLOCKED_LABEL : asked ? "Needs you" : running ? `${running} running` : working ? "Working" : done ? `${done} done` : "Ready",
    asking: blocked || asked,
    working,
    unread: hasUnreadAttention(home),
    running,
    undoable: home.home?.setAside !== undefined,
  };
}
