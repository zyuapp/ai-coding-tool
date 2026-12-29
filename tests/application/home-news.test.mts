import assert from "node:assert/strict";
import { test } from "vitest";
import { NEWS_GATHER_MS } from "../../src/application/home-news.ts";
import { reduce, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import type { PairedComputer } from "../../src/application/state/computers.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import { isHome, type HomeState } from "../../src/domain/home.ts";
import { followedNotes } from "../../src/domain/coordination.ts";
import { THREAD_STORE_VERSION, validateThreadStoreData } from "../../src/domain/thread-storage.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { activeRun, correlatedRunEvent, required, task, workspace } from "./workspace-reducer-fixtures.mts";

/** Home telling the user of threads it did not start: here, and on a paired computer "studio". */

const PROJECTLESS = { id: "projectless", kind: "projectless" as const, root: "/tmp" };
const LATER = 60_000;
const SESSION = { id: "s", deviceId: "d", deviceName: "Device", startedAt: 1, lastSeenAt: 1, sequence: 0, connection: "live" as const };

const said = (id: string, kind: "user" | "assistant", text: string): ConversationMessage => ({ id, kind, text, at: 1 }) as ConversationMessage;

function home(overrides: Partial<Thread> = {}, state: HomeState = { usedAt: 100 }): Thread {
  return task("home", { role: "coordinator", title: "Home", home: state, messages: [said("h1", "user", "Hello"), said("h2", "assistant", "Hi")], continuation: { provider: "claude", value: "s" }, continuationStatus: "available", ...overrides });
}

const own = (id: string, overrides: Partial<Thread> = {}) => task(id, { title: `Thread ${id}`, messages: [said(`${id}-1`, "user", "Go"), said(`${id}-2`, "assistant", `Result of ${id}`)], ...overrides });

/** Home beside threads the user started, all working and none on screen. */
function busy(threads: Thread[], overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return workspace({
    threads: [overrides.threads?.[0] ?? home(), ...threads],
    currentId: "home",
    activeRuns: Object.fromEntries(threads.map(({ id }) => [id, activeRun(id, `run-${id}`)])),
    runStatuses: Object.fromEntries(threads.map(({ id }) => [id, "running" as const])),
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "threads")),
  });
}

const ends = (id: string, status: "succeeded" | "failed" | "cancelled" = "succeeded") => correlatedRunEvent(id, `run-${id}`, 1, { type: "run.status", status, ...(status === "failed" ? { error: "The build broke" } : {}) } as never);
const asks = (id: string): WorkspaceInput[] => [
  correlatedRunEvent(id, `run-${id}`, 1, { type: "approval.requested", approvalId: `ask-${id}`, intent: { toolId: "t", name: "Bash", input: { command: "ls" } }, title: "Bash", description: "" }),
  correlatedRunEvent(id, `run-${id}`, 2, { type: "run.status", status: "awaiting-approval" }),
];
const due = (after = LATER): WorkspaceInput => ({ type: "coordination.due", at: Date.now() + after });

function played(state: WorkspaceState, ...inputs: WorkspaceInput[]): WorkspaceTransition {
  let last: WorkspaceTransition = { state, effects: [] };
  const effects: WorkspaceTransition["effects"] = [];
  for (const input of inputs) {
    last = reduce(last.state, input);
    effects.push(...last.effects);
  }
  return { state: last.state, effects };
}

const homeOf = (state: WorkspaceState) => required(state.threads.find(isHome));
const held = (state: WorkspaceState) => followedNotes(homeOf(state)).map((note) => [note.threadId, note.followed.kind]);
/** What Home was woken to tell, one entry a message, each naming its threads in the order they are told. */
const told = (state: WorkspaceState) => Object.values(state.pendingRuns).filter((pending) => pending.taskId === "home")
  .map((pending) => [...pending.text.matchAll(/thread\/([\w-]+)\)/g)].map((match) => match[1]));
const announced = (transition: WorkspaceTransition) => transition.effects.flatMap((effect) => effect.type === "announce-thread" ? [effect.notice.taskId] : []);

test("a thread the user started finishes, and Home tells it once in its own words", () => {
  const ended = played(busy([own("a")]), ends("a"));
  assert.deepEqual(told(ended.state), [], "others may be about to end");
  const wake = required(ended.effects.find((effect) => effect.type === "schedule-coordination-wake"), "nothing polls, so the message has to be timed");
  assert.ok(wake.type === "schedule-coordination-wake" && wake.at !== null && wake.at <= Date.now() + NEWS_GATHER_MS);
  const { state } = played(ended.state, due());
  assert.deepEqual(told(state), [["a"]]);
  assert.match(Object.values(state.pendingRuns)[0]!.text, /Result of a/);

  const pendingId = Object.keys(state.pendingRuns)[0]!;
  const running = reduce(state, { type: "run.resolved", pendingId, workspace: PROJECTLESS });
  assert.deepEqual(held(running.state), [], "it is said, and not again");
  assert.ok(running.effects.some((effect) => effect.type === "start-run"));
});

test("a thread starting or working on is never news", () => {
  const { state } = played(busy([own("a")]), correlatedRunEvent("a", "run-a", 1, { type: "assistant.delta", messageId: "m", text: "Halfway" } as never), due());
  assert.deepEqual([held(state), told(state)], [[], []]);
});

test("threads ending close together are one message: waiting first, then failed, then finished", () => {
  const { state } = played(busy([own("a"), own("b"), own("c")]), ends("a"), ends("b", "failed"), ...asks("c"), due());
  assert.deepEqual(told(state), [["c", "b", "a"]]);
});

test("Home's own turn telling the news raises no second notification, whether it ends well or badly", () => {
  for (const status of ["succeeded", "failed"] as const) {
    const ended = played(busy([own("a")], { focused: false }), ends("a"));
    assert.deepEqual(announced(ended), ["a"]);
    const telling = played(ended.state, due());
    const { state } = reduce(telling.state, { type: "run.resolved", pendingId: Object.keys(telling.state.pendingRuns)[0]!, workspace: PROJECTLESS });
    const run = required(state.activeRuns.home);
    const over = played(state,
      correlatedRunEvent("home", run.runId, 1, { type: "assistant.delta", messageId: "m", text: "Thread a is done." } as never),
      correlatedRunEvent("home", run.runId, 2, { type: "run.status", status, ...(status === "failed" ? { error: "No" } : {}) } as never));
    assert.equal(over.state.activeRuns.home, undefined);
    assert.deepEqual(announced(over), [], status);
  }
});

test("a thread open in front of the user is not news, and one merely left open behind another app is", () => {
  const open = busy([own("a")], { currentId: "a", focused: true });
  assert.deepEqual(held(played(open, ends("a")).state), []);
  assert.deepEqual(held(played({ ...open, focused: false }, ends("a")).state), [["a", "finished"]]);
});

test("news the user has since seen or dealt with is dropped before Home says it", () => {
  const away = busy([own("a", { role: "coordinator" }), own("b")], { present: false, focused: false });
  const both = played(away, ends("a"), ...asks("b")).state;
  assert.deepEqual(held(both).length, 2);
  const cases: [string, WorkspaceInput, string[]][] = [
    ["opened here", { type: "task.select", taskId: "a" }, ["b"]],
    ["read on a phone", { type: "task.seen", taskId: "a" }, ["b"]],
    ["muted", { type: "coordination.set-muted", taskId: "a", muted: true }, ["b"]],
    ["archived", { type: "task.archive", taskId: "a" }, ["b"]],
    ["dismissed", { type: "task.dismiss-all" }, ["b"]],
  ];
  for (const [what, input, left] of cases) {
    const from = what === "opened here" ? { ...both, focused: true } : both;
    assert.deepEqual(held(reduce(from, input).state).map(([id]) => id), left, what);
  }
  const answered = reduce(both, { type: "run.decide", taskId: "b", runId: "run-b", approvalId: "ask-b", allow: true });
  assert.deepEqual(held(answered.state).map(([id]) => id), ["a"], "its question was answered");
});

test("while nobody is there news gathers, and coming back brings one catch-up, waiting first", () => {
  const away = played(busy([own("a"), own("b"), own("c")], { present: false, focused: false }), ends("a"), due(), ends("b", "failed"), due(), ...asks("c"), due());
  assert.deepEqual(told(away.state), []);
  const back = played(away.state, { type: "desktop.presence", present: true }, due());
  assert.deepEqual(told(back.state), [["c", "b", "a"]]);
});

test("a computer nobody sits at speaks to whoever reads it from a phone or a paired computer", () => {
  const waiting = played(busy([own("a")], { present: false, focused: false }), ends("a")).state;
  const line = (kind: "phone" | "computer", focused = false) => ({ ...waiting, focused, remote: { ...waiting.remote, sessions: [{ ...SESSION, kind }] } });
  assert.deepEqual(told(played(line("phone"), due()).state), [["a"]]);
  assert.deepEqual(told(played(line("computer"), due()).state), [], "a computer stays on the line with nobody at it");
  assert.deepEqual(told(played(line("computer", true), due()).state), [["a"]], "it is on that computer's screen");
});

test("news waits while Home is busy or waits out a usage limit", () => {
  const working = busy([own("a")]);
  const occupied = { ...working, activeRuns: { ...working.activeRuns, home: activeRun("home", "run-home") } };
  const after = played(occupied, ends("a"), due());
  assert.deepEqual([held(after.state), told(after.state)], [[["a", "finished"]], []]);
  const free = played(after.state, correlatedRunEvent("home", "run-home", 1, { type: "run.status", status: "succeeded" }), due());
  assert.deepEqual(told(free.state), [["a"]]);
  const paused = busy([own("a")], { threads: [home({ limitPause: { resetsAt: Date.now() + 3_600_000, window: "session", pausedAt: 1 } })] });
  assert.deepEqual(told(played(paused, ends("a"), due()).state), []);
});

test("what is not the user's to hear from Home is never noted", () => {
  const silent: [string, Thread[], WorkspaceInput, Partial<WorkspaceState>?][] = [
    ["a reviewer", [own("a", { role: "reviewer" })], ends("a")],
    ["a muted thread", [own("a", { muted: true })], ends("a")],
    ["a thread under Home, which hears of it as its own", [own("a", { parentId: "home" })], ends("a")],
    ["a thread under another coordinator", [own("a", { parentId: "lead" }), own("lead", { role: "coordinator" })], ends("a")],
    ["a side chat", [own("a"), own("b")], ends("a"), { sideChats: [{ id: "a", sourceThreadId: "b" }] as never }],
    ["a turn the user stopped", [own("a")], ends("a", "cancelled")],
  ];
  for (const [what, threads, input, overrides] of silent) assert.deepEqual(held(played(busy(threads, overrides), input).state), [], what);
  const quiet = busy([own("a")]);
  const run = activeRun("a", "run-a", { quiet: true, origin: "automation", acknowledged: true });
  assert.deepEqual(held(played({ ...quiet, activeRuns: { a: run } }, ends("a")).state), [], "a scheduled run with nothing to report");
});

test("a coordinator the user started is news once its last thread is done, in its own turn", () => {
  const lead = own("lead", { role: "coordinator" });
  const state = busy([lead, own("a", { parentId: "lead" })]);
  assert.deepEqual(held(played(state, ends("lead")).state), [], "its thread works on");
  assert.deepEqual(held(played({ ...state, activeRuns: { lead: activeRun("lead", "run-lead") } }, ends("lead")).state), [["lead", "finished"]]);
});

test("a Home the user never wrote to says nothing, and writing to it makes it speak", () => {
  const unused = busy([own("a")], { threads: [home({ messages: [] }, {})] });
  assert.deepEqual(held(played(unused, ends("a")).state), []);
  const used = played(busy([own("a")], { threads: [home({}, {})] }), { type: "task.send", taskId: "home", text: "Morning", attachments: [] } as WorkspaceInput);
  const begun = reduce(used.state, { type: "run.resolved", pendingId: Object.keys(used.state.pendingRuns)[0]!, workspace: PROJECTLESS }).state;
  assert.deepEqual(held(played(begun, ends("a")).state), [["a", "finished"]]);
});

test("a restart tells nothing old, and keeps what was not yet said", () => {
  const before = played(busy([own("a"), own("old", { outcome: "finished", runEndedAt: 50 })], { present: false }), ends("a")).state;
  const stored = { version: THREAD_STORE_VERSION, tasks: JSON.parse(JSON.stringify(before.threads)) as Thread[], projects: [], worktrees: [], lastFolder: null };
  assert.ok(validateThreadStoreData(stored as never));
  const loaded = played(workspace(), { type: "store.loaded", data: stored } as WorkspaceInput, due());
  assert.deepEqual(told(loaded.state), [["a"]]);
});

/** Paired computer "studio", whose Home has heard that this one speaks unless told otherwise. */
const THERE: HomeState = { speaker: { homeId: "home", usedAt: 100 } };
const studio = (threads: Thread[], overrides: Partial<WorkspaceState> = {}, there: HomeState = THERE) => workspace({ present: false, focused: false, threads: [{ ...home({ messages: [] }, there), id: "home-there" }, ...threads], ...overrides });
const pairedWith = (holder: WorkspaceState | null, overrides: Partial<PairedComputer> = {}): PairedComputer => ({ id: "studio", name: "studio", host: "studio.ts.net", status: "connected", error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder, ...overrides });
const here = (holder: WorkspaceState | null, state: HomeState = { usedAt: 100 }, overrides: Partial<PairedComputer> = {}) => {
  const base = workspace({ threads: [home({}, state)], currentId: "home" });
  return { ...base, computers: { ...base.computers, paired: [pairedWith(holder, overrides)] } };
};
const hears = (holder: WorkspaceState): WorkspaceInput => ({ type: "computer.state", id: "studio", state: holder });
const working = (id: string) => ({ activeRuns: { [id]: activeRun(id, `run-${id}`) } });
const done = (id: string, at: number, overrides: Partial<Thread> = {}) => own(id, { outcome: "finished", outcomeUnread: true, runEndedAt: at, ...overrides } as Partial<Thread>);

test("a thread on a paired computer is told here, naming the computer", () => {
  const { state } = played(here(null), hears(studio([own("far")], working("far"))), hears(studio([done("far", 500)])), due());
  assert.deepEqual(told(state), [["far"]]);
  assert.match(Object.values(state.pendingRuns)[0]!.text, /on studio/);
});

test("a computer met for the first time brings no old news, and what ended while its line was down or this app closed is told once", () => {
  const met = played(here(null), hears(studio([done("old", 400)])));
  assert.deepEqual(held(met.state), []);
  const caught = played(met.state, hears(studio([done("old", 400), done("new", 500)])));
  assert.deepEqual(held(caught.state), [["new", "finished"]]);
  const told = { ...homeOf(caught.state), coordinationNotes: undefined };
  const again = { ...here(null), threads: [JSON.parse(JSON.stringify(told)) as Thread] };
  assert.deepEqual(held(played(again, hears(studio([done("old", 400), done("new", 500)]))).state), [], "a restart hears it all again");
  assert.deepEqual(held(played(again, hears(studio([done("old", 400), done("new", 500), done("newest", 600)]))).state), [["newest", "finished"]]);
});

test("a paired computer's thread is not news once seen there, nor while open here", () => {
  const met = played(here(null), hears(studio([own("far")], working("far")))).state;
  assert.deepEqual(held(played(met, hears(studio([done("far", 500)])), hears(studio([done("far", 500, { outcomeUnread: undefined })]))).state), []);
  const viewing = { ...met, focused: true, computers: { ...met.computers, active: "studio" } };
  assert.deepEqual(held(played(viewing, hears(studio([done("far", 500)], { currentId: "far" }))).state), []);
});

test("only the Home the user wrote to last speaks: it says so to each computer, whose own stays quiet until written to", () => {
  const claimed = (transition: WorkspaceTransition) => transition.effects.flatMap((effect) => effect.type === "computer.forward" ? effect.inputs : []);
  const fresh = studio([], {}, { usedAt: 50 });
  const [claim] = claimed(played(here(null), hears(fresh)));
  assert.deepEqual(claim, { type: "home.speak", homeId: "home", usedAt: 100 });
  assert.deepEqual(claimed(played(here(null), hears(studio([])))), [], "it has heard already");
  assert.deepEqual(claimed(played(here(null), hears(studio([], {}, { usedAt: 900 })))), [], "the user wrote there since");

  const there = busy([own("a")], { threads: [home({}, { usedAt: 50 })] });
  assert.deepEqual(held(played(there, ends("a")).state), [["a", "finished"]]);
  assert.deepEqual(held(played(there, claim!, ends("a")).state), []);
  const resumed = busy([own("a")], { threads: [home({}, { usedAt: 200, speaker: { homeId: "other", usedAt: 100 } })] });
  assert.deepEqual(held(played(resumed, ends("a")).state), [["a", "finished"]]);
});

test("a computer too old to hear who speaks is asked nothing, and its threads are left to its own notices", () => {
  const old = { usedAt: 50 };
  const from = here(null, undefined, { capabilities: COMPUTER_CAPABILITIES.filter((item) => item !== "command:home.speak") });
  const { state, effects } = played(from, hears(studio([own("far")], working("far"), old)), hears(studio([done("far", 500)], {}, old)));
  assert.deepEqual(held(state), []);
  assert.ok(!effects.some((effect) => effect.type === "computer.forward"));
});

test("a question asked while the line is down waits for it, since it may be answered by then", () => {
  const approval = { approvals: { "run-far": { approvalId: "p1", runId: "run-far", taskId: "far", toolName: "Bash", input: {} } } } as unknown as Partial<WorkspaceState>;
  const waiting = studio([own("far")], { activeRuns: { far: activeRun("far", "run-far", { status: "awaiting-approval" }) }, ...approval });
  const asked = played(here(null), hears(studio([own("far")], working("far"))), hears(waiting)).state;
  assert.deepEqual(held(asked), [["far", "waiting"]]);
  const down = { ...asked, computers: { ...asked.computers, paired: [pairedWith(waiting, { status: "offline" })] } };
  assert.deepEqual(told(played(down, due()).state), []);
  assert.deepEqual(told(played(asked, due()).state), [["far"]]);
});
