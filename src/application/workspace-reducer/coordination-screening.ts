/** What a coordinator's threads need, which it looks at before the user is asked, and when that becomes the user's. */
import type { WorkspaceEffect, WorkspaceTransition } from "./types.js";
import { settled } from "./shared.js";
import { coordinationMembers, type CoordinationMember } from "../coordination.js";
import { decisionHeadline, reportHeadline } from "../coordination-messages.js";
import { heldByLimit } from "../limit-pauses.js";
import { announced } from "../notices.js";
import { settledHeadline } from "../run-testimony.js";
import { threadBusy } from "../run-record.js";
import { updateThread } from "../thread-run-state.js";
import type { WorkspaceState } from "../workspace-state.js";
import { isStuck, openDecisions, stuckVerdict, type ScreenedNeed } from "../../domain/coordination.js";
import type { Thread } from "../../domain/thread.js";

/**
 * Lets go of each need a coordinator is done looking at: quietly once it is met, as when its decision
 * is answered or its thread is working again, and with a word to the user once it is theirs, as when
 * the run that heard it ends with it still open.
 */
export function withScreeningSettled(state: WorkspaceState, leadId: string, at: number): WorkspaceTransition {
  const lead = state.threads.find((item) => item.id === leadId);
  if (!lead?.screening) return settled(state);
  const members = new Map(coordinationMembers(state, leadId).map((member) => [member.thread.id, member]));
  const kept: ScreenedNeed[] = [];
  const effects: WorkspaceEffect[] = [];
  for (const need of lead.screening) {
    const member = members.get(need.threadId);
    if (!member || !stillNeeded(state, member, need)) continue;
    if (at < need.until && lookingAt(state, lead, need, at)) kept.push(need);
    else effects.push(...putToUser(state, lead, member.thread, need));
  }
  if (kept.length === lead.screening.length) return settled(state);
  return settled(updateThread(state, leadId, ({ screening: _settled, ...thread }) => kept.length ? { ...thread, screening: kept } : thread), effects);
}

/** When the first need a live coordinator still looks at becomes the user's whatever it is doing, or null while it has none. */
export function nextScreeningEnd(lead: Thread): number | null {
  return lead.screening?.length ? Math.min(...lead.screening.map((need) => need.until)) : null;
}

function stillNeeded(state: WorkspaceState, member: CoordinationMember, need: ScreenedNeed): boolean {
  const { thread } = member;
  if (need.decisionId !== undefined) return openDecisions(thread).some((decision) => decision.id === need.decisionId);
  return isStuck(thread) && !threadBusy(member.computer ? member.holder : state, thread.id);
}

/** Whether the coordinator has yet to hear a need, and will without the user, or is still in the run that heard it. */
function lookingAt(state: WorkspaceState, lead: Thread, need: ScreenedNeed, at: number): boolean {
  const note = lead.coordinationNotes?.find((item) => item.id === need.noteId);
  return note ? !note.quiet && !heldByLimit(state, lead.id, at) : threadBusy(state, lead.id);
}

function putToUser(state: WorkspaceState, lead: Thread, thread: Thread, need: ScreenedNeed): WorkspaceEffect[] {
  const decision = need.decisionId === undefined ? undefined : openDecisions(thread).find((item) => item.id === need.decisionId);
  if (decision) return announced(state, lead, decisionHeadline(decision), "decision");
  if (stuckVerdict(thread)?.summary) return announced(state, thread, reportHeadline(thread.report!), "blocked");
  const last = thread.messages.at(-1);
  return announced(state, thread, settledHeadline("failed", last?.kind === "system" && last.tone === "error" ? last.text : undefined)!, "failed");
}
