/**
 * What a coordinator hears of one of its threads. Wherever the thread is, what it did comes in as
 * member facts, from its own events here or from what a paired computer says it holds, and is heard
 * here the same way: the notes its coordinator wakes to and what the user is told.
 */
import type { WorkspaceEffect, WorkspaceTransition } from "./workspace-reducer/types.js";
import { coordinationNote, decisionHeadline, decisionNote, endedAsking, reportHeadline, reportNote, turnNote } from "./coordination-messages.js";
import { announced, waitingHeadline } from "./notices.js";
import { settledHeadline, type RunSurfacing } from "./run-testimony.js";
import type { TurnStatus } from "./run-settlement.js";
import { afterward } from "./workspace-reducer/slice.js";
import { editThread, notedIn, threadsOf, type ThreadsEdit } from "./workspace-reducer/thread-edits.js";
import type { WorkspaceState } from "./workspace-state.js";
import { SCREENING_MS, stuckVerdict, withCoordinationNote, withScreening, type CoordinationNote, type CoordinationThread, type CoordinationReport, type Decision, type ScreenedNeed } from "../domain/coordination.js";
import type { Thread } from "../domain/thread.js";

/**
 * One thing a coordinator's thread did. `runId` is the run it happened in, whose end it is heard
 * with, and `usersOwn` says the user's own message started that run. What a thread here tells the
 * user itself, of what it found, what it waits on and how its turn ended, comes as a fact only from
 * a thread whose own computer keeps it to itself.
 */
export type MemberFact =
  /** It showed up on the paired computer `computer`, which is heard quietly. */
  | { kind: "arrived"; computer: string }
  | { kind: "raised"; decision: Decision; runId?: string | undefined; usersOwn: boolean }
  | { kind: "reported"; report: CoordinationReport; runId?: string | undefined; usersOwn: boolean }
  | { kind: "found"; headline: string }
  | { kind: "waiting"; on: { toolName: string } | { question: string } }
  /**
   * Its turn ended, `monitoring` when a background shell or monitor of its own is still going. `tell` is how
   * the user is told, as a run here says it: why it surfaces and the failure it ended with.
   */
  | { kind: "ended"; status: TurnStatus; quiet: boolean; usersOwn: boolean; monitoring: boolean; tell?: { surfacing: RunSurfacing | null; failure?: string | undefined } };

type HeardFacts = { notes: CoordinationNote[]; needs: ScreenedNeed[]; effects: WorkspaceEffect[] };

/**
 * What a coordinator hears of `member`'s facts, in order. Progress is not news: only a thread that is
 * blocked, done or failed leaves a note. A decision, and a thread whose turn ended with it stuck, is
 * its coordinator's to look at before the user hears of it, unless the user's own message started
 * that turn: they are there, so they are told at once and the coordinator hears it with its next wake.
 * A turn that ends on a question is no news beside the question.
 */
export function heardFacts(state: WorkspaceState, lead: Thread, member: Thread, facts: readonly MemberFact[], at: number): HeardFacts {
  const heard: HeardFacts = { notes: [], needs: [], effects: [] };
  const screened = (note: CoordinationNote, decisionId?: string) => heard.needs.push({ threadId: member.id, ...(decisionId ? { decisionId } : {}), noteId: note.id, until: at + SCREENING_MS });
  for (const fact of facts) {
    switch (fact.kind) {
      case "arrived":
        heard.notes.push(coordinationNote(member.id, `"${member.title}" started on ${fact.computer}.`, at, { quiet: true }));
        break;
      case "raised": {
        const note = decisionNote(member, fact.decision, at, fact.usersOwn ? { putToUser: true, runId: fact.runId } : {});
        heard.notes.push(note);
        if (fact.usersOwn) heard.effects.push(...announced(state, lead, decisionHeadline(fact.decision), "decision"));
        else screened(note, fact.decision.id);
        break;
      }
      case "reported": {
        if (fact.report.state === "working") break;
        const done = fact.report.state === "done";
        const note = reportNote(member, fact.report, at, { runId: fact.runId, quiet: fact.usersOwn && !done });
        heard.notes.push(note);
        if (done) break;
        if (fact.usersOwn) heard.effects.push(...announced(state, member, reportHeadline(fact.report), "blocked"));
        /** One still running is stuck once that run ends, which is heard then. */
        else if (!fact.runId) screened(note);
        break;
      }
      case "found":
        heard.effects.push(...announced(state, member, fact.headline, "finding"));
        break;
      case "waiting":
        heard.effects.push(...announced(state, member, waitingHeadline(fact.on), "waiting"));
        break;
      case "ended": {
        if (fact.status === "succeeded" && endedAsking(member)) break;
        const note = turnNote(member, fact.status, at, { quiet: fact.quiet, monitoring: fact.monitoring });
        heard.notes.push(note);
        if (!fact.quiet && !fact.usersOwn && fact.status !== "cancelled" && stuckVerdict(member)) {
          screened(note);
          break;
        }
        const headline = fact.tell ? settledHeadline(fact.tell.surfacing, fact.tell.failure) : null;
        if (headline) heard.effects.push(...announced(state, member, headline, fact.tell!.surfacing === "failed" ? "failed" : "finished"));
        break;
      }
    }
  }
  return heard;
}

/** Its coordinator here hearing `member`'s facts: each note kept for its next wake, and what the user is told. */
export function withFactsHeard(state: WorkspaceState, lead: Thread, member: Thread, facts: readonly MemberFact[], at: number): WorkspaceTransition {
  const { notes, needs, effects } = heardFacts(state, lead, member, facts, at);
  return { state: notes.length ? afterward(state, { edits: [notedIn(threadsOf(state), lead.id, notes, needs)] }) : state, effects };
}

/** {@link withFactsHeard}, on the threads an input is changing, as `state` reads with them in. */
export function factsHeardIn(state: WorkspaceState, threads: ThreadsEdit<CoordinationThread>, lead: Thread, member: Thread, facts: readonly MemberFact[], at: number): { threads: ThreadsEdit<CoordinationThread>; effects: WorkspaceEffect[] } {
  const { notes, needs, effects } = heardFacts(afterward(state, { edits: [threads] }), lead, member, facts, at);
  if (!notes.length) return { threads, effects };
  return { threads: editThread(threads, lead.id, (item) => ({ coordinationNotes: notes.reduce(withCoordinationNote, item).coordinationNotes, screening: withScreening(item, needs).screening })), effects };
}
