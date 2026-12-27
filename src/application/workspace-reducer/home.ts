/** Starting Home's conversation over, and taking that back. */
import { coordinationNote } from "../coordination-messages.js";
import { composerOf, focusComposerIn } from "../composer-drafts.js";
import { latestUserMessage } from "../notices.js";
import { drained, unsent } from "./run-queue.js";
import { runsForgottenIn, runsOf } from "./run-edits.js";
import { now } from "./shared.js";
import { inTurn, type Step } from "./slice.js";
import { conversationSwitchedIn, notedIn, threadsOf } from "./thread-edits.js";
import type { WorkspaceEffect, WorkspaceInput } from "./types.js";
import type { WorkspaceState } from "../workspace-state.js";
import { isHome, startedFresh, undone } from "../../domain/home.js";
import type { Thread } from "../../domain/thread.js";

export const HOME_INPUTS = ["home.start-fresh", "home.undo"] as const;
type HomeInput = Extract<WorkspaceInput, { type: (typeof HOME_INPUTS)[number] }>;

export function reduceHome(state: WorkspaceState, input: HomeInput): Step {
  const home = state.threads.find(isHome);
  if (!home) return {};
  if (input.type === "home.undo") return home.home?.setAside ? switched(state, home, undone) : {};
  return home.messages.length ? switched(state, home, startedFresh) : {};
}

/**
 * Home on another conversation. Whatever it was running for the one before stops, what the user had
 * queued goes back to the composer, and its session is let go, so the next message starts or resumes
 * the one this conversation has. News that run was still telling the user is owed to them again.
 */
function switched(state: WorkspaceState, home: Thread, to: (home: Thread, at: number) => Thread): Step {
  const { id } = home;
  const at = now();
  const active = state.activeRuns[id];
  const news = active ? newsBeingTold(home) : undefined;
  const pending = Object.values(state.pendingRuns).filter((run) => run.taskId === id);
  const effects: WorkspaceEffect[] = [
    ...(active ? [{ type: "send-run-command" as const, command: { type: "cancel" as const, taskId: id, runId: active.runId } }] : []),
    { type: "send-run-command", command: { type: "role", taskId: id } },
  ];
  return inTurn(state, { effects }, [
    ...pending.map((run) => (next: WorkspaceState) => unsent(next, run)),
    (next) => drained(next, id, "hand-back"),
    (next) => {
      const changed = conversationSwitchedIn(threadsOf(next), home, (thread) => to(news ? { ...thread, messages: thread.messages.slice(0, thread.messages.indexOf(news)) } : thread, at));
      return {
        edits: [
          runsForgottenIn(runsOf(next), new Set([id])),
          news ? notedIn(changed, id, [coordinationNote(id, news.text, at)]) : changed,
          ...(next.currentId === id ? [focusComposerIn(composerOf(next))] : []),
        ],
        clearsError: true,
      };
    },
  ]);
}

/** The threads' news Home's run was woken with, or nothing when the user's own message started it. */
function newsBeingTold(home: Thread) {
  const asked = latestUserMessage(home);
  return asked?.origin?.kind === "coordination" ? asked : undefined;
}
