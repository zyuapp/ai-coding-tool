import assert from "node:assert/strict";
import { test } from "vitest";
import type { InFlightThread } from "../../src/application/in-flight.ts";
import type { PairedComputer } from "../../src/application/state/computers.ts";
import type { ActiveRun } from "../../src/application/thread-run-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { activeRun, automation, task, workspace } from "./workspace-reducer-fixtures.mts";

const HOME = task("home", { role: "coordinator", home: {}, title: "Home" });
const DECISION = { id: "d1", question: "Which?", options: [], raisedAt: 1 };
const LIMIT = { window: "session" as const, pausedAt: 1, resetsAt: Date.now() + 3_600_000 };

function runs(...entries: Array<string | [string, Partial<ActiveRun>]>): Record<string, ActiveRun> {
  return Object.fromEntries(entries.map((entry) => {
    const [id, overrides] = typeof entry === "string" ? [entry, {}] as const : entry;
    return [id, activeRun(id, `run-${id}`, overrides)];
  }));
}

const APPROVAL = { status: "awaiting-approval" } as Partial<ActiveRun>;
const question = (blocking: boolean): Partial<ActiveRun> => ({ questions: [{ id: "q", questionId: "q", requestId: "r", runId: "run", header: "", question: "Which?", options: [], blocking }] });

function onHome(threads: Thread[], overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return workspace({ threads: [HOME, ...threads], currentId: "home", ...overrides });
}

function computer(name: string, state: WorkspaceState, overrides: Partial<PairedComputer> = {}): PairedComputer {
  return { id: name, name, host: `${name}.ts.net`, status: "connected", error: null, pairedAt: 1, state, ...overrides };
}

const paired = (state: WorkspaceState, ...computers: PairedComputer[]): WorkspaceState => ({ ...state, computers: { ...state.computers, paired: computers } });
const listed = (state: WorkspaceState) => deriveView(state).inFlight;
const ids = (threads: readonly InFlightThread[]) => threads.map((thread) => thread.id);

test("Home lists every thread going or waiting on the user, those waiting first, whoever started them", () => {
  const state = onHome([
    task("mine", { projectId: "shop", sortIndex: 1 }), task("homes", { parentId: "home", sortIndex: 2 }), task("asks", { rankedAt: 5 }), task("approves", { rankedAt: 9 }),
    task("done", { outcome: "finished", outcomeUnread: true }), task("idle"),
  ], { projects: [{ id: "shop", root: "/code/web-shop" }], activeRuns: runs("mine", "homes", ["asks", question(true)], ["approves", APPROVAL]) });
  assert.deepEqual(listed(state).map(({ id, status }) => [id, status]), [["approves", "approval"], ["asks", "asking"], ["mine", "working"], ["homes", "working"]]);
  assert.deepEqual(listed(state).find(({ id }) => id === "mine"), { id: "mine", title: "mine", status: "working", project: "web-shop", computer: null });
  assert.deepEqual(listed({ ...state, activeRuns: {} }), [], "a finished thread, read or not, is not going on");
});

test("a thread that works on while it asks is working, and one held by a decision waits", () => {
  const state = onHome([task("asks"), task("decides", { decisions: [DECISION] }), task("stuck", { parentId: "home", report: { state: "blocked", summary: "No key", at: 1 } })], { activeRuns: runs(["asks", question(false)]) });
  assert.deepEqual(Object.fromEntries(listed(state).map(({ id, status }) => [id, status])), { decides: "asking", stuck: "blocked", asks: "working" });
});

test("a thread the sidebar keeps under Running is listed until it is over", () => {
  const watch = { ...automation("watches"), endsWhen: "The check passes." };
  const state = onHome([task("watches"), task("resumes", { limitPause: LIMIT })], { automations: [watch] });
  assert.deepEqual(Object.fromEntries(listed(state).map(({ id, status }) => [id, status])), { watches: "monitoring", resumes: "paused" });
});

test("what the sidebar gives no row of its own is not listed", () => {
  const state = onHome([
    task("lead", { role: "coordinator" }), task("member", { parentId: "lead" }),
    task("filed", { archivedAt: 1 }), task("later", { snoozedUntil: Date.now() + 60_000 }), task("chat"),
  ], {
    sideChats: [{ id: "chat", sourceThreadId: "lead" }] as unknown as WorkspaceState["sideChats"],
    activeRuns: runs("home", ["member", APPROVAL], "filed", "later", "chat"),
  });
  assert.deepEqual(listed(state).map(({ id, status }) => [id, status]), [["lead", "approval"]], "a coordinator's row speaks for its threads");
});

test("paired computers' threads are listed while their line is up, and claim nothing once it drops", () => {
  const laptop = workspace({
    threads: [task("their-home", { role: "coordinator", home: {} }), task("theirs", { projectId: "photos" }), task("waits")],
    projects: [{ id: "photos", root: "/code/photos" }],
    activeRuns: runs("their-home", "theirs", ["waits", APPROVAL]),
  });
  const own = onHome([task("mine")], { activeRuns: runs("mine") });
  const up = paired(own, computer("laptop", laptop));
  assert.deepEqual(ids(listed(up)), ["waits", "mine", "theirs"]);
  assert.deepEqual(listed(up).at(-1), { id: "theirs", title: "theirs", status: "working", project: "photos", computer: "laptop" });
  assert.deepEqual(ids(listed({ ...up, computers: { ...up.computers, picked: ["this"] } })), ["waits", "mine", "theirs"], "what the sidebar is narrowed to does not narrow Home");
  for (const status of ["offline", "connecting"] as const) assert.deepEqual(ids(listed(paired(own, computer("laptop", laptop, { status })))), ["mine"], status);
});

test("the list is gathered only on Home, and stands still while its threads talk", () => {
  const state = onHome([task("mine")], { activeRuns: runs("mine") });
  const before = listed(state);
  const talking = { ...state, threads: state.threads.map((thread) => thread.id === "mine" ? { ...thread, updatedAt: 9 } : thread), activeRuns: runs(["mine", { sequence: 4 }]) };
  assert.equal(listed(talking), before);
  assert.deepEqual(listed({ ...state, currentId: "mine" }), []);
});
