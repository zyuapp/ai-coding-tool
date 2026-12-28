/** What moves Home between its days besides the user picking one. */
import { selectedComputer } from "./state/computers.js";
import { findView } from "./workspace-find.js";
import type { WorkspaceInput, WorkspaceTransition } from "./workspace-reducer/types.js";
import type { WorkspaceState } from "./workspace-state.js";
import { shownScreen } from "./workspace-zen.js";
import { isHome } from "../domain/home.js";
import { homeDayAt } from "../domain/home-days.js";
import type { Thread } from "../domain/thread.js";

/** The thread on screen, whichever computer holds it. */
export function shownThreadIn(state: WorkspaceState): Thread | undefined {
  const shown = selectedComputer(state)?.state ?? state;
  return shown.currentId ? shown.threads.find((thread) => thread.id === shown.currentId) : undefined;
}

/** Whether the user's own message went to `home`, so today is where it appears. */
function sentTo(home: Thread, input: WorkspaceInput): boolean {
  if (input.type === "attachments.send") return !input.start && (input.taskId ?? home.id) === home.id;
  if (input.type !== "task.send" || input.from !== undefined || input.sender !== undefined) return false;
  return input.taskId === undefined ? input.text === undefined : input.taskId === home.id;
}

/** The message something just asked Home to show: the match find stepped to, or the quote of an annotation. */
function soughtIn(before: WorkspaceState, after: WorkspaceState, home: Thread): string | undefined {
  if (after.annotationReveal !== before.annotationReveal && after.annotationReveal?.taskId === home.id) return after.annotationReveal.messageId;
  const shown = selectedComputer(after)?.state ?? after;
  if (shown.find?.target.kind !== "thread" || shown.find.target.taskId !== home.id) return undefined;
  const was = selectedComputer(before)?.state ?? before;
  const hit = findView(shown, home)?.hit;
  const held = findView(was, was.threads.find((thread) => thread.id === home.id))?.hit;
  return hit?.messageId === held?.messageId ? undefined : hit?.messageId;
}

/**
 * Home opens on today: leaving it, opening the window again, or sending it a message lets an earlier
 * day go. A message sought on another day takes Home to that day, so nothing it holds is out of reach.
 */
export function settledHomeDay(before: WorkspaceState, input: WorkspaceInput, transition: WorkspaceTransition, now: number): WorkspaceTransition {
  const after = transition.state;
  const homeDay = nextHomeDay(before, input, transition, now);
  return homeDay === after.homeDay ? transition : { ...transition, state: { ...after, homeDay } };
}

function nextHomeDay(before: WorkspaceState, input: WorkspaceInput, { state: after, result }: WorkspaceTransition, now: number): WorkspaceState["homeDay"] {
  const { homeDay } = after;
  const shown = selectedComputer(after)?.state ?? after;
  if (!homeDay && !shown.find && after.annotationReveal === before.annotationReveal) return null;
  const home = shownThreadIn(after);
  if (!home || !isHome(home) || input.type === "view.mounted" || shownScreen(before) !== shownScreen(after)) return null;
  if (result?.ok !== false && sentTo(home, input)) return null;
  const sought = soughtIn(before, after, home);
  const message = sought === undefined ? undefined : home.messages.find((item) => item.id === sought);
  return message ? homeDayAt(message.at, now) : homeDay;
}
