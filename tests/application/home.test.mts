import assert from "node:assert/strict";
import { test } from "vitest";
import { homeView } from "../../src/application/home-view.ts";
import { applyMobilePatch, diffMobileView, projectMobileView } from "../../src/application/mobile-projection.ts";
import { reduce, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import { notesTold, undoNote } from "../../src/application/coordination-view.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { threadActivity } from "../../src/application/thread-activity.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import { isHome } from "../../src/domain/home.ts";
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

test("starting fresh forgets the conversation and its session while the threads work on", () => {
  const state = workspace({ threads: [home(), errand("one")], ...working("one") });
  const fresh = played(state, { type: "home.start-fresh" });
  assert.deepEqual(homeOf(fresh.state).messages, []);
  assert.ok(fresh.effects.some((effect) => effect.type === "send-run-command" && effect.command.type === "role" && effect.command.taskId === "home" && effect.command.coordinationRole === undefined), "a session still warm is let go");
  assert.ok(fresh.state.activeRuns.one);

  const asked = started(played(fresh.state, { type: "task.send", taskId: "home", text: "What was the word?" }))[0]!;
  assert.equal(asked.continuation, undefined);
  assert.doesNotMatch(asked.prompt, /blorptang/);
  assert.match(asked.prompt, /"one" \[one\] · working/, "it still knows which threads are its own");
});

test("Undo brings the conversation and its session back, with what the threads reported meanwhile told to it", () => {
  const state = workspace({ threads: [home(), errand("one")], ...working("one") });
  const reported = played(state, { type: "home.start-fresh" }, correlatedRunEvent("one", "run-one", 1, { type: "run.status", status: "succeeded" }));
  assert.match(texts(homeOf(reported.state)).join(), /"one" ended its turn/, "a thread started before the fresh start is still reported");
  const runId = required(reported.state.activeRuns.home).runId;
  const settled = played(reported.state, correlatedRunEvent("home", runId, 1, { type: "run.status", status: "succeeded" }));

  const undone = played(settled.state, { type: "home.undo" });
  assert.deepEqual(texts(homeOf(undone.state)).slice(0, 2), ["The word is blorptang", "Noted"]);
  assert.match(texts(homeOf(undone.state))[2]!, /"one" ended its turn/);
  assert.equal(homeOf(undone.state).home?.setAside, undefined);
  const asked = started(played(undone.state, { type: "task.send", taskId: "home", text: "And now?" }))[0]!;
  assert.deepEqual(asked.continuation, SESSION);
  assert.match(asked.prompt, /"one" ended its turn/, "the session brought back never read it");
});

const remembers = (change: MemoryChange): WorkspaceInput => ({ type: "coordination.remembered", taskId: "home", change });

test("Home's memory outlasts a fresh start, and each session reads what it has not", () => {
  const asked = (state: WorkspaceState, text: string) => started(played(state, { type: "task.send", taskId: "home", text }))[0]!.prompt;
  const talking = workspace({ threads: [home({ messages: ASKED.slice(0, 1) }), errand("one")], ...working("home", "one") });
  const saved = reduce(talking, remembers({ kind: "remember", text: "Answer in French" })).state;
  const settled = reduce(saved, correlatedRunEvent("home", "run-home", 1, { type: "run.status", status: "succeeded" })).state;
  assert.doesNotMatch(asked(settled, "And now?"), /Answer in French/, "the session that saved it knows it");

  const fresh = played(settled, { type: "home.start-fresh" }).state;
  assert.match(asked(fresh, "Hello"), /Your memory:\n- \[n1\] Answer in French/);
  assert.doesNotMatch(asked(played(fresh, { type: "home.undo" }).state, "And now?"), /Answer in French/, "the session Undo brings back has read it");

  /** The new session is woken by news and reads the edit, which the one put away never saw. */
  const edited = played(fresh, { type: "memory.edit", taskId: "home", noteId: "n1", text: "Answer in Spanish" }, correlatedRunEvent("one", "run-one", 1, { type: "run.status", status: "succeeded" })).state;
  const stored = validateThreadStoreData({ tasks: [homeOf(edited)], projects: [], worktrees: [], lastFolder: null });
  assert.ok(stored.ok);
  const reloaded = reduce(workspace(), { type: "store.loaded", data: stored.data }).state;
  assert.match(asked(played(reloaded, { type: "home.undo" }).state, "And now?"), /the user changed it since you last read it\):\n- \[n1\] Answer in Spanish/);
});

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

test("the user's next message ends the offer to undo, and a second fresh start before it does not", () => {
  const twice = played(workspace({ threads: [home()] }), { type: "home.start-fresh" }, { type: "home.start-fresh" });
  assert.deepEqual(texts(homeOf(played(twice.state, { type: "home.undo" }).state)), texts(home()));
  const written = played(twice.state, { type: "task.send", taskId: "home", text: "Something new" });
  assert.equal(homeOf(written.state).home?.setAside, undefined);
  assert.deepEqual(texts(homeOf(played(written.state, { type: "home.undo" }).state)), ["Something new"]);
});

test("starting fresh while Home is telling of a finished thread stops that turn and tells it again", () => {
  const news = said("m3", "user", "\"one\" ended its turn.", { kind: "coordination" });
  const state = workspace({ threads: [home({ messages: [...ASKED, news] }), errand("one")], ...working("home") });
  const fresh = reduce(state, { type: "home.start-fresh" });
  assert.ok(fresh.effects.some((effect) => effect.type === "send-run-command" && effect.command.type === "cancel" && effect.command.runId === "run-home"));
  assert.match(required(Object.values(fresh.state.pendingRuns)[0]).text, /"one" ended its turn/);
  assert.deepEqual(texts(homeOf(played(fresh.state, { type: "home.undo" }).state)).slice(0, 2), texts(home()));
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
  assert.deepEqual(view.thread?.members?.map((member) => [member.id, member.startedAt !== undefined]).sort(), [["before", false], ["since", true]], "a thread over before the fresh start stands nowhere in the new conversation");
  const next = projectMobileView({ ...state, ...working("since") }, 100);
  const patch = diffMobileView(view, next)!;
  assert.equal(patch.home?.running, 1);
  assert.deepEqual(applyMobilePatch(view, patch)?.home, next.home);
  assert.ok(!("home" in diffMobileView(view, { ...view, error: "No." })!));
});
