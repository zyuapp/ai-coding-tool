/**
 * What Home tells the user of threads that do not work under it: one that finished, failed or waits on
 * them, on this computer or a paired one. Each leaves Home a note as it happens, dropped once the user
 * has seen it for themselves. Home only tells; the thread's own notice is the one that reaches them away.
 *
 * Every computer has a Home, and the one the user wrote to last speaks for all it is paired with. It
 * says so to each of those computers, whose own Home then stays quiet until the user writes to it again.
 */
import { followedNote } from "./coordination-messages.js";
import { coordinatorRoster } from "./coordination.js";
import { waitingHeadline } from "./notices.js";
import type { PairedComputer } from "./state/computers.js";
import { sideChatIds } from "./state/side-chats.js";
import { threadActivity, threadChanges, type ThreadChange } from "./thread-activity.js";
import { threadOnScreen } from "./thread-attention.js";
import { updateThread } from "./thread-run-state.js";
import type { WorkspaceEffect, WorkspaceInput } from "./workspace-reducer/types.js";
import type { WorkspaceState } from "./workspace-state.js";
import { BACKGROUND_HOLD_MS, followedNotes, isCoordinator, openDecisions, withCoordinationNote, worksUnderCoordinator, type CoordinationNote, type Followed } from "../domain/coordination.js";
import { isHome, type HomeState, type HomeThread } from "../domain/home.js";
import type { Thread } from "../domain/thread.js";

/** How long the first of several threads to end waits for the others, so Home says them in one message. */
export const NEWS_GATHER_MS = 10_000;

const SPEAK = "command:home.speak";

/** Something that happened on a thread, and the words for what it asks when it waits. */
type Happened = { thread: Thread; followed: Followed; asks?: string };

type HomeNews = { state: WorkspaceState; effects: WorkspaceEffect[] };

/** Takes in what an input did to the threads Home follows, and lets go of what it was to say and no longer need. */
export function followedNews(previous: WorkspaceState, next: WorkspaceState, input: WorkspaceInput, at: number): HomeNews {
  const found = next.threads.find(isHome);
  if (!found) return { state: next, effects: [] };
  const threads = threadChanges(previous.threads, next.threads);
  const heard = withComputersHeard(previous, next, withUse(threads, found));
  const happened = [...speaksHere(heard.home) ? happenedHere(previous, next, threads) : [], ...heard.happened];
  let home = heard.home;
  for (const item of happened) {
    if (!lookingAt(next, item.thread.id, item.followed.computer)) home = withCoordinationNote(home, noteOf(next, item, at));
  }
  home = withSeenDropped(next, home, input);
  const state = home === found ? next : updateThread(next, found.id, () => home);
  return { state, effects: claims(previous, next, found, home) };
}

/** Whether someone is there to read what Home says: at this computer, with its phone app open, or looking at it from a paired one. */
export function readerHere(state: Pick<WorkspaceState, "present" | "focused" | "remote">): boolean {
  return state.present || state.remote.sessions.some((session) => session.connection === "live" && (session.kind === "phone" || state.focused));
}

/**
 * What Home is to tell now, waiting threads first: nothing until one of its notes has waited for the
 * others, then every one but those held for background work. What a thread out of reach asks is held,
 * since it may be answered already.
 */
export function newsDue(state: WorkspaceState, home: Thread, at: number): CoordinationNote[] {
  const notes = followedNotes(home).filter(({ followed }) => followed.kind !== "waiting" || holderOf(state, followed.computer)?.reached);
  if (!notes.some((note) => !note.quiet && at >= note.heldUntil!)) return [];
  const order: readonly Followed["kind"][] = ["waiting", "failed", "finished"];
  return notes.filter((note) => note.heldUntil! <= at + NEWS_GATHER_MS).sort((left, right) => order.indexOf(left.followed.kind) - order.indexOf(right.followed.kind));
}

/** The state of the computer holding a followed thread, as last heard, and whether its line is up. */
export function holderOf(state: WorkspaceState, computer: string | undefined): { state: WorkspaceState; reached: boolean } | undefined {
  if (computer === undefined) return { state, reached: true };
  const paired = state.computers.paired.find((item) => item.id === computer);
  return paired?.state ? { state: paired.state, reached: paired.status === "connected" } : undefined;
}

const homeState = (home: HomeThread): HomeState => home.home!;

/** Whether this computer's Home speaks for its own threads. */
function speaksHere(home: HomeThread): boolean {
  const { usedAt, speaker } = homeState(home);
  return usedAt !== undefined && !(speaker && speaker.usedAt >= usedAt);
}

/** Whether Home speaks for a paired computer's threads, which that computer's own Home has to have heard, so no two ever do. */
function speaksFor(home: Thread, holder: WorkspaceState): boolean {
  const theirs = holder.threads.find(isHome);
  return theirs !== undefined && homeState(theirs).speaker?.homeId === home.id && !speaksHere(theirs);
}

/** Tells each paired computer in reach that the user wrote to this Home last, unless it knows. One from before Homes spoke cannot hear it. */
function claims(previous: WorkspaceState, next: WorkspaceState, before: Thread, home: Thread): WorkspaceEffect[] {
  const { usedAt } = homeState(home);
  if (usedAt === undefined || next.computers.paired === previous.computers.paired && homeState(before).usedAt === usedAt) return [];
  const was = new Map(previous.computers.paired.map((computer) => [computer.id, computer]));
  return next.computers.paired.flatMap((computer): WorkspaceEffect[] => {
    if (computer.status !== "connected" || !computer.state || !computer.capabilities?.includes(SPEAK)) return [];
    const theirs = computer.state.threads.find(isHome);
    const prior = was.get(computer.id);
    if (!theirs || homeState(before).usedAt === usedAt && prior?.status === "connected" && prior.state?.threads.find(isHome) === theirs) return [];
    const known = Math.max(homeState(theirs).usedAt ?? 0, homeState(theirs).speaker?.usedAt ?? 0);
    return usedAt > known ? [{ type: "computer.forward", id: computer.id, inputs: [{ type: "home.speak", homeId: home.id, usedAt }], silent: true }] : [];
  });
}

/** Home with when the user last wrote to it, read off the messages an input added. */
function withUse(threads: readonly ThreadChange[], home: Thread): Thread {
  const change = threads.find(({ id }) => id === home.id);
  if (!change?.before || change.before.messages === home.messages) return home;
  let usedAt = homeState(home).usedAt ?? 0;
  for (let index = change.before.messages.length; index < home.messages.length; index += 1) {
    const message = home.messages[index]!;
    if (message.kind === "user" && !message.origin && !message.withdrawn) usedAt = Math.max(usedAt, message.at);
  }
  return usedAt > (homeState(home).usedAt ?? 0) ? { ...home, home: { ...homeState(home), usedAt } } : home;
}

/** Whether a thread's news is Home's to tell: not a coordinator's to hear, nor one the user keeps out of their list or quiet. */
function isFollowed(holder: WorkspaceState, thread: Thread): boolean {
  return !isHome(thread) && thread.archivedAt === undefined && thread.role !== "reviewer" && !thread.muted && thread.snoozedUntil === undefined
    && !worksUnderCoordinator(holder.threads, thread) && !sideChatIds(holder).has(thread.id);
}

/** A turn that ended with something to say. A coordinator's is not over while its threads work on. */
function endedIn(holder: WorkspaceState, thread: Thread, computer?: string): Happened[] {
  if (thread.outcome !== "finished" && thread.outcome !== "failed" || !isFollowed(holder, thread)) return [];
  if (isCoordinator(thread) && coordinatorRoster(holder, thread, threadActivity(holder)).running) return [];
  return [{ thread, followed: { kind: thread.outcome, key: String(thread.runEndedAt), ...(computer === undefined ? {} : { computer }), ...(thread.outcomeUnread ? { unread: true as const } : {}) } }];
}

/** What a thread has stopped to ask of the user, by the id of each approval, question and decision, and its words. */
function asksOf(holder: WorkspaceState, thread: Thread): [string, string][] {
  const run = holder.activeRuns[thread.id];
  const approval = run?.status === "awaiting-approval" ? holder.approvals[run.runId] : undefined;
  return [
    ...(approval ? [[approval.approvalId, waitingHeadline(approval)] as [string, string]] : []),
    ...(run?.questions ?? []).flatMap((question): [string, string][] => question.blocking ? [[question.requestId, question.question]] : []),
    ...(isCoordinator(thread) ? openDecisions(thread).map((decision): [string, string] => [decision.id, decision.question]) : []),
  ];
}

function askedIn(holder: WorkspaceState, thread: Thread, known: ReadonlySet<string>, computer?: string): Happened[] {
  if (!isFollowed(holder, thread)) return [];
  const fresh = asksOf(holder, thread).find(([key]) => !known.has(key));
  return fresh ? [{ thread, asks: fresh[1], followed: { kind: "waiting", key: fresh[0], ...(computer === undefined ? {} : { computer }) } }] : [];
}

/** What an input did to this computer's threads. One that has only just been loaded did nothing. */
function happenedHere(previous: WorkspaceState, next: WorkspaceState, threads: readonly ThreadChange[]): Happened[] {
  const happened = threads.flatMap(({ before, after }) => before && after && endedSince(after, before.runEndedAt) ? endedIn(next, after) : []);
  const moved = new Set(threads.flatMap(({ before, after }) => before && after && before.decisions !== after.decisions ? [after.id] : []));
  if (previous.activeRuns !== next.activeRuns) for (const id of Object.keys(next.activeRuns)) if (previous.activeRuns[id] !== next.activeRuns[id]) moved.add(id);
  for (const id of moved) {
    const thread = next.threads.find((item) => item.id === id);
    const before = previous.threads.find((item) => item.id === id);
    if (thread) happened.push(...askedIn(next, thread, new Set(before ? asksOf(previous, before).map(([key]) => key) : [])));
  }
  return happened;
}

function endedSince(thread: Thread, since: number | undefined): boolean {
  return thread.runEndedAt !== undefined && thread.runEndedAt > (since ?? 0);
}

/**
 * What paired computers' threads did since each was last heard, which Home keeps, so what happened while
 * a line was down or this app was closed is told once. A computer heard for the first time has only old
 * news, and one Home does not speak for is heard and nothing said of it.
 */
function withComputersHeard(previous: WorkspaceState, next: WorkspaceState, home: Thread): { home: Thread; happened: Happened[] } {
  if (previous.computers.paired === next.computers.paired) return { home, happened: [] };
  const was = new Map(previous.computers.paired.map((computer) => [computer.id, computer]));
  const happened: Happened[] = [];
  const heard = { ...homeState(home).heard };
  let moved = false;
  for (const computer of next.computers.paired) {
    const prior = was.get(computer.id)?.state ?? null;
    was.delete(computer.id);
    const holder = computer.state;
    if (!holder || prior && prior.threads === holder.threads && prior.activeRuns === holder.activeRuns && prior.approvals === holder.approvals) continue;
    const known = heard[computer.id];
    const now = hearing(computer, holder, prior, known);
    if (known && now.at === known.at && now.asks.length === known.asks.length && now.asks.every((ask, index) => ask === known.asks[index])) continue;
    heard[computer.id] = { at: now.at, asks: now.asks };
    moved = true;
    if (known && speaksFor(home, holder)) happened.push(...now.happened);
  }
  for (const gone of was.keys()) if (heard[gone]) { delete heard[gone]; moved = true; }
  return moved ? { home: { ...home, home: { ...homeState(home), heard } }, happened } : { home, happened };
}

function hearing(computer: PairedComputer, holder: WorkspaceState, prior: WorkspaceState | null, known: { at: number; asks: string[] } | undefined) {
  const since = known?.at ?? 0;
  const asked = new Set(known?.asks);
  const happened: Happened[] = [];
  let at = since;
  for (const { before, after } of threadChanges(prior?.threads ?? [], holder.threads)) {
    if (!after || !endedSince(after, before ? before.runEndedAt : since)) continue;
    at = Math.max(at, after.runEndedAt!);
    happened.push(...endedIn(holder, after, computer.id));
  }
  const asks: string[] = [];
  for (const thread of holder.threads) {
    if (!holder.activeRuns[thread.id] && !thread.decisions) continue;
    asks.push(...asksOf(holder, thread).map(([key]) => key));
    happened.push(...askedIn(holder, thread, asked, computer.id));
  }
  return { at, asks, happened };
}

function noteOf(state: WorkspaceState, { thread, followed, asks }: Happened, at: number): CoordinationNote {
  const { state: holder } = holderOf(state, followed.computer)!;
  const computer = state.computers.paired.find((item) => item.id === followed.computer);
  const project = holder.projects.find((item) => item.id === thread.projectId);
  /** Its own background work still going may wake it to say more, so its end waits for that as a coordinator's thread's does. */
  const wait = followed.kind === "finished" && threadActivity(holder).monitoring.has(thread.id) ? BACKGROUND_HOLD_MS : NEWS_GATHER_MS;
  return followedNote(thread, followed, { project, computer: computer?.name, asks }, at, at + wait);
}

/** Whether the user has the thread open in front of them, here or at the computer holding it. */
function lookingAt(state: WorkspaceState, threadId: string, computer: string | undefined): boolean {
  if (computer === undefined) return state.focused && threadOnScreen(state, threadId);
  const holder = holderOf(state, computer)?.state;
  if (!holder) return false;
  const { threads, currentId, sideChats, docks } = holder;
  return state.focused && state.computers.active === computer && threadOnScreen({ threads, currentId, sideChats, docks }, threadId)
    || holder.present && holder.focused && threadOnScreen(holder, threadId);
}

function withSeenDropped(state: WorkspaceState, home: Thread, input: WorkspaceInput): Thread {
  const notes = home.coordinationNotes;
  if (!notes?.some((note) => note.followed)) return home;
  const kept = notes.filter((note) => !note.followed || stands(state, note.threadId, note.followed) && !(input.type === "task.seen" && input.taskId === note.threadId));
  if (kept.length === notes.length) return home;
  const { coordinationNotes: _dropped, ...rest } = home;
  return kept.length ? { ...rest, coordinationNotes: kept } : rest;
}

/** Whether what a note says is still so and still unseen. A computer that has said nothing since this app started is taken at its word. */
function stands(state: WorkspaceState, threadId: string, followed: Followed): boolean {
  if (followed.computer !== undefined && state.computers.paired.length && !state.computers.paired.some((item) => item.id === followed.computer)) return false;
  const holder = holderOf(state, followed.computer)?.state;
  if (!holder) return true;
  const thread = holder.threads.find((item) => item.id === threadId);
  if (!thread || !isFollowed(holder, thread) || lookingAt(state, threadId, followed.computer)) return false;
  if (followed.kind === "waiting") return asksOf(holder, thread).some(([key]) => key === followed.key);
  return thread.outcome === followed.kind && String(thread.runEndedAt) === followed.key && !(followed.unread && !thread.outcomeUnread);
}
