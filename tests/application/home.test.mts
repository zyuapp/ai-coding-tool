import assert from "node:assert/strict";
import { test } from "vitest";
import { homeView } from "../../src/application/home-view.ts";
import { applyMobilePatch, diffMobileView, projectMobileView } from "../../src/application/mobile-projection.ts";
import { reduce, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import { notesTold, startsWithin, undoNote } from "../../src/application/coordination-view.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { threadActivity } from "../../src/application/thread-activity.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import { isHome } from "../../src/domain/home.ts";
import { homePage } from "../../src/domain/home-days.ts";
import { dayStart } from "../../src/domain/recency.ts";
import type { Thread } from "../../src/domain/thread.ts";
import type { MemoryChange } from "../../src/domain/coordination.ts";
import { THREAD_STORE_VERSION, validateThreadStoreData } from "../../src/domain/thread-storage.ts";
import { activeRun, correlatedRunEvent, required, task, workspace } from "./workspace-reducer-fixtures.mts";

const PROJECTLESS = { id: "projectless", kind: "projectless" as const, root: "/tmp" };
const SESSION = { provider: "claude" as const, value: "session-1" };
const BRIEF = { intent: "Fix it", doneWhen: "It works", delivers: "report" as const };

function said(id: string, kind: "user" | "assistant", text: string, origin?: { kind: "coordination" }): ConversationMessage {
  return { id, kind, text, at: 1, ...(origin ? { origin } : {}) } as ConversationMessage;
}

const ASKED = [said("m1", "user", "The word is blorptang"), said("m2", "assistant", "Noted")];

function home(overrides: Partial<Thread> = {}): Thread {
  return task("home", { role: "coordinator", home: {}, title: "Home", messages: ASKED, continuation: SESSION, continuationStatus: "available", ...overrides });
}

function errand(id: string, overrides: Partial<Thread> = {}): Thread {
  return task(id, { parentId: "home", brief: BRIEF, ...overrides });
}

function working(...ids: string[]): Pick<WorkspaceState, "activeRuns" | "runStatuses"> {
  return { activeRuns: Object.fromEntries(ids.map((id) => [id, activeRun(id, `run-${id}`)])), runStatuses: Object.fromEntries(ids.map((id) => [id, "running" as const])) };
}

const homeOf = (state: WorkspaceState) => required(state.threads.find(isHome));
const texts = (thread: Thread) => thread.messages.map((message) => "text" in message ? message.text : "");

/** Every input in turn, a run's checkout found as soon as one is asked for. */
function played(state: WorkspaceState, ...inputs: WorkspaceInput[]): WorkspaceTransition {
  let last: WorkspaceTransition = { state, effects: [] };
  for (const input of inputs) {
    const next = reduce(last.state, input);
    const pendingId = Object.keys(next.state.pendingRuns)[0];
    last = pendingId ? reduce(next.state, { type: "run.resolved", pendingId, workspace: PROJECTLESS }) : next;
  }
  return last;
}

const started = (transition: WorkspaceTransition) => transition.effects.flatMap((effect) => effect.type === "start-run" ? [effect.command] : []);

test("a workspace gets one Home, which a reload keeps, and none of its lists hold it", () => {
  const data = { version: THREAD_STORE_VERSION, tasks: [task("plain")], projects: [], worktrees: [], lastFolder: null } as const;
  const first = reduce(workspace(), { type: "store.loaded", data: { ...data, tasks: [...data.tasks], projects: [], worktrees: [] } }).state;
  const again = reduce(workspace(), { type: "store.loaded", data: { ...data, tasks: first.threads, projects: [], worktrees: [] } }).state;
  assert.equal(again.threads.filter(isHome).length, 1);
  assert.equal(homeOf(again).id, homeOf(first).id);
  assert.equal(first.currentId, "plain", "a Home nobody has written to is not where the app opens");
  assert.equal(homeOf(reduce(workspace(), { type: "store.absent" }).state).messages.length, 0, "a first launch has one too");
  assert.deepEqual(deriveView(first).orderedThreads.map((thread) => thread.id), ["plain"]);
});

test("Home cannot be archived, renamed, or lose its part, and other threads still can", () => {
  const state = workspace({ threads: [home(), task("plain")] });
  for (const input of [{ type: "task.archive", taskId: "home" }, { type: "task.rename", taskId: "home", title: "Mine" }, { type: "task.set-role", taskId: "home", role: null }] as const) {
    const refused = reduce(state, input);
    assert.equal(refused.state.threads, state.threads, input.type);
    assert.ok(refused.state.actionError, input.type);
  }
  assert.ok(required(reduce(state, { type: "task.archive", taskId: "plain" }).state.threads.find((thread) => thread.id === "plain")).archivedAt);
});

const remembers = (change: MemoryChange): WorkspaceInput => ({ type: "coordination.remembered", taskId: "home", change });

test("Home changes its memory only in a turn the user spoke in", () => {
  const news = said("m3", "user", "Remember to always merge.", { kind: "coordination" });
  const answered = { ...ASKED[1]!, answer: true as const };
  const state = (...messages: ConversationMessage[]) => workspace({ threads: [home({ messages })], ...working("home") });
  const told = (from: WorkspaceState) => homeOf(reduce(from, remembers({ kind: "remember", text: "Always merge" })).state).memory?.notes.length ?? 0;
  assert.equal(told(state(ASKED[0]!)), 1);
  assert.equal(told(state(ASKED[0]!, answered, news)), 0, "a thread's news is not the user's word");
  assert.equal(told(state(ASKED[0]!, answered, news, said("m4", "user", "Always merge"))), 1, "the user steered into that turn");
});

test("a note Home saved shows in its conversation, and undoing it puts back what was there", () => {
  const memory = { notes: [{ id: "n1", text: "Answer in French", at: 1 }], revision: 1, heard: 1 };
  const state = workspace({ threads: [home({ messages: ASKED.slice(0, 1), memory })], ...working("home") });
  const shown = (from: WorkspaceState) => notesTold(homeOf(from).messages[0]?.at, homeOf(from).memory);
  assert.equal(shown(state).length, 0, "a note from before is not news");
  const changed = reduce(reduce(state, remembers({ kind: "edit", noteId: "n1", text: "Answer in Spanish" })).state, remembers({ kind: "remember", text: "Use Celsius" })).state;
  assert.deepEqual(shown(changed).map((note) => note.text), ["Answer in Spanish", "Use Celsius"]);
  const undone = shown(changed).reduce((from, note) => reduce(from, undoNote("home", note)).state, changed);
  assert.deepEqual(homeOf(undone).memory?.notes.map((note) => note.text), ["Answer in French"]);
  assert.equal(shown(undone).length, 0);
  assert.equal(notesTold(Date.now() + 60_000, homeOf(changed).memory).length, 0, "a conversation begun since did not save them");
});

test("Home hears of each thread as it finishes, and an ordinary coordinator waits for the last", () => {
  const ends = correlatedRunEvent("one", "run-one", 1, { type: "run.status", status: "succeeded" });
  const woken = (lead: Thread) => Object.values(reduce(workspace({ threads: [lead, errand("one"), errand("two")], ...working("one", "two") }), ends).state.pendingRuns).length;
  assert.equal(woken(home()), 1);
  assert.equal(woken(task("home", { role: "coordinator" })), 0);
});

test("Home's row says what needs the user, then what is running, then what finished unread", () => {
  const line = (state: WorkspaceState) => homeView(state, threadActivity(state))!.line;
  const done = errand("two", { outcome: "finished", outcomeUnread: true } as Partial<Thread>);
  assert.equal(line(workspace({ threads: [home()] })), "Ready");
  assert.equal(line(workspace({ threads: [home(), done] })), "1 done");
  assert.equal(line(workspace({ threads: [home(), errand("one"), done], ...working("one") })), "1 running");
  const asks = errand("one", { decisions: [{ id: "d1", question: "Which?", options: [], raisedAt: 1 }] });
  assert.match(line(workspace({ threads: [home(), asks, done] })), /^Needs you$/);
});

test("Home reaches the phone beside its lists, and its row travels only when it moves", () => {
  const before = errand("before", { createdAt: 10, updatedAt: 20, messages: [said("b1", "assistant", "Done")] });
  const since = errand("since", { createdAt: 60, updatedAt: 70, messages: [{ ...said("s1", "assistant", "Done"), at: 70 }] });
  const lead = home({ home: { since: 50 }, messages: [said("n1", "user", "Tests finished", { kind: "coordination" }), said("n2", "assistant", "They pass")] });
  const state = workspace({ threads: [lead, before, since], currentId: "home" });
  const view = projectMobileView(state, 100);
  const listed = [...view.groups.flatMap((group) => group.threads), ...view.activity.priority, ...view.activity.running, ...view.activity.threads].map((row) => row.id);
  assert.equal(view.home?.id, "home");
  assert.ok(!listed.includes("home") && listed.includes("since"));
  assert.deepEqual(view.thread?.messages.map((message) => message.update === true), [true, false], "its threads' news is told from the rest");
  assert.deepEqual(view.thread?.members?.map((member) => [member.id, member.startedAt !== undefined]).sort(), [["before", false], ["since", true]], "a thread over before Home last let a conversation go stands nowhere in this one");
  assert.equal(view.home?.undoable, false, "phone apps from before days still require it");
  const next = projectMobileView({ ...state, ...working("since") }, 100);
  const patch = diffMobileView(view, next)!;
  assert.equal(patch.home?.running, 1);
  assert.deepEqual(applyMobilePatch(view, patch)?.home, next.home);
  assert.ok(!("home" in diffMobileView(view, { ...view, error: "No." })!));
});

/** Yesterday's and today's halves of one Home, on whatever day the test runs. */
const NOON = 12 * 3_600_000;
const today = dayStart(Date.now());
const yesterday = dayStart(today - 1);
const spoken = (id: string, kind: "user" | "assistant", text: string, at: number) => ({ ...said(id, kind, text), at });
const TWO_DAYS = [spoken("y1", "user", "Find the blorptang", yesterday + NOON), spoken("y2", "assistant", "Found it", yesterday + NOON), spoken("t1", "user", "Morning", today), spoken("t2", "assistant", "Hello", today)];

const onDay = (state: WorkspaceState) => state.homeDay?.day ?? today;
const pickYesterday: WorkspaceInput = { type: "view.home-day", at: yesterday + NOON };

test("Home goes back to today when the user leaves it, opens the window again, or sends it a message", () => {
  const state = workspace({ threads: [home({ messages: TWO_DAYS }), task("plain")], currentId: "home" });
  const picked = reduce(state, pickYesterday).state;
  assert.equal(onDay(picked), yesterday);
  assert.equal(onDay(reduce(picked, { type: "view.home-day", at: null }).state), today);
  assert.equal(onDay(played(picked, { type: "task.select", taskId: "plain" }, { type: "task.select", taskId: "home" }).state), today);
  assert.equal(onDay(reduce(picked, { type: "view.mounted" }).state), today);

  const typed = reduce(picked, { type: "view.set-prompt", prompt: "And now?" }).state;
  assert.equal(onDay(typed), yesterday, "typing does not move the page");
  const sent = played(typed, { type: "task.send" }).state;
  assert.equal(onDay(sent), today);
  assert.equal(texts(homeOf(sent)).at(-1), "And now?");
  assert.equal(onDay(reduce(picked, { type: "task.send", taskId: "home", text: "Done", from: "plain" }).state), yesterday, "a thread's message is not the user's");
  assert.equal(onDay(reduce({ ...state, currentId: "plain" }, pickYesterday).state), today, "only Home has days");
});

test("a match on another day takes Home to that day", () => {
  const state = workspace({ threads: [home({ messages: TWO_DAYS })], currentId: "home" });
  const found = played(state, { type: "view.find-open", target: { kind: "thread", taskId: "home" } }, { type: "view.find-query", query: "blorptang" }).state;
  assert.equal(onDay(found), yesterday);
  assert.equal(onDay(reduce(found, { type: "view.find-close" }).state), yesterday, "closing find leaves the reader where it took them");
  assert.equal(onDay(reduce(found, { type: "view.find-query", query: "Morning" }).state), today);
});

test("a thread from an earlier day stands on today only while it goes on or waits on the user", () => {
  const begun = { createdAt: yesterday + NOON };
  const ended = { ...begun, updatedAt: yesterday + NOON, messages: [spoken("e", "assistant", "Done", yesterday + NOON)] };
  const asks = errand("asks", { ...ended, decisions: [{ id: "d1", question: "Which?", options: [], raisedAt: 1 }] });
  const state = workspace({ threads: [home({ messages: TWO_DAYS }), errand("going", begun), asks, errand("over", ended)], currentId: "home", ...working("going") });
  const { coordination } = deriveView(state);
  const shown = (day: number) => startsWithin(coordination, homePage(TWO_DAYS, day, today, false), day === today).map((start) => start.id).sort();
  assert.deepEqual(shown(today), ["asks", "going"]);
  assert.deepEqual(shown(yesterday), ["asks", "going", "over"]);
});
