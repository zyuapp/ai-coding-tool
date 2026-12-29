import assert from "node:assert/strict";
import { test } from "vitest";
import { executeWorkspaceInput, type WorkspaceExecution, type WorkspaceExecutionHost } from "../../src/application/workspace-execution.ts";
import type { WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { answerThreadRequest, type ThreadRequestHost } from "../../src/host/thread-requests.ts";
import type { ThreadRequest, ThreadResponse } from "../../src/contracts/threads.ts";
import type { Thread } from "../../src/domain/thread.ts";
import type { WorktreeStatus } from "../../src/domain/worktree.ts";
import { MAX_OPEN_DECISIONS } from "../../src/domain/coordination.ts";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";
import { task, workspace } from "../application/workspace-reducer-fixtures.mts";

const NO_COORDINATOR = "This thread works under no coordinator, so there is no one to report to and nothing was recorded. Say it in your reply instead.";
const OUTSIDE_COORDINATION = "Only a coordinator and the threads working under it can raise decisions, so nothing was recorded. Ask the user in your reply instead.";
const DECISIONS_FULL = `This thread already has ${MAX_OPEN_DECISIONS} decisions waiting on the user, so this one was not raised. Wait for their answers, or ask in your reply instead.`;
const raised = (whose: string) => `Raised. ${whose} arrives in this thread as a message. If you cannot go on without it, end your turn.`;
const RAISED = raised("The answer, your coordinator's or the user's,");
const READ_FROM_NOW = "You and every thread you start from now on read it.";

/** The window as the tools reach it. Inputs wait behind `hold` while it is shut. */
function window(initial: WorkspaceState) {
  let state = initial;
  let open: Promise<void> = Promise.resolve();
  let release = () => {};
  const execution: WorkspaceExecutionHost = { state: () => state, commit: (next) => { state = next; }, perform: async () => {} };
  const later = (input: WorkspaceInput): WorkspaceExecution => {
    const run = open.then(() => executeWorkspaceInput(input, execution));
    return { accepted: run.then((made) => made.accepted), completed: run.then((made) => made.completed) };
  };
  const host: ThreadRequestHost = {
    state: () => state,
    desktop: {} as ThreadRequestHost["desktop"],
    dispatch: async (input) => { await later(input).completed; },
    execute: later,
    waiters: { current: [] },
  };
  return {
    host,
    set: (next: WorkspaceState) => { state = next; },
    hold: () => { open = new Promise<void>((resolve) => { release = resolve; }); },
    release: () => release(),
  };
}

type Asked<Op extends ThreadRequest["op"]> = Omit<Extract<ThreadRequest, { op: Op }>, "type" | "requestId" | "taskId">;

function ask(host: ThreadRequestHost, taskId: string, request: Asked<"report"> | Asked<"decision"> | Asked<"memory"> | Asked<"answer"> | Asked<"resolve">): Promise<ThreadResponse> {
  return answerThreadRequest(host, { type: "thread.request", requestId: "r1", taskId, ...request } as ThreadRequest);
}

function result(response: ThreadResponse) {
  if (!response.ok) assert.fail(response.message);
  return response.result;
}

function refusal(response: ThreadResponse) {
  assert.equal(response.ok, false);
  return response.ok ? "" : response.message;
}

const team = () => workspace({ threads: [task("lead", { role: "coordinator" }), task("worker", { parentId: "lead" }), task("alone"), task("far", { remoteLead: { threadId: "lead-there", title: "Lead", computer: "Laptop" } })] });

test("a report is answered with what the window recorded, in the words the tool has always used", async () => {
  const { host } = window(team());
  assert.deepEqual(result(await ask(host, "alone", { op: "report", state: "done", summary: "Done" })), { recorded: false, note: NO_COORDINATOR });
  assert.deepEqual(result(await ask(host, "worker", { op: "report", state: "working", summary: "Halfway" })), { recorded: true, note: "Noted. Progress is not passed on; report again when you are blocked, done, or failed." });
  assert.deepEqual(result(await ask(host, "worker", { op: "report", state: "blocked", summary: "Needs a token" })), { recorded: true, note: "Reported. Your coordinator hears it when this turn ends." });
  assert.deepEqual(result(await ask(host, "far", { op: "report", state: "done", summary: "Shipped" })), { recorded: true, note: "Reported. Your coordinator hears it when this turn ends." });
  assert.equal(host.state().threads[2].report, undefined);
  assert.equal(host.state().threads[3].report?.summary, "Shipped");
  assert.equal(host.state().actionError, null, "a refusal answers the tool, never the user");
});

test("a report that finds its thread out of coordination once the window takes it records nothing", async () => {
  const desk = window(team());
  desk.hold();
  const asked = ask(desk.host, "worker", { op: "report", state: "done", summary: "PR #42" });
  desk.set({ ...desk.host.state(), threads: desk.host.state().threads.map((thread) => thread.id === "worker" ? task("worker") : thread) });
  desk.release();
  assert.deepEqual(result(await asked), { recorded: false, note: NO_COORDINATOR });
  assert.equal(desk.host.state().threads[1].report, undefined);
});

test("a decision is answered with what the window raised, or why it raised nothing", async () => {
  const waiting = Array.from({ length: MAX_OPEN_DECISIONS }, (_, index) => ({ id: `d${index}`, question: `Q${index}?`, options: [], raisedAt: index }));
  const { host } = window(workspace({ threads: [...team().threads, task("full", { parentId: "lead", decisions: waiting })] }));
  const question: Asked<"decision"> = { op: "decision", request: { question: "Ship it?", options: [] } };
  assert.deepEqual(result(await ask(host, "alone", question)), { recorded: false, note: OUTSIDE_COORDINATION });
  assert.deepEqual(result(await ask(host, "ghost", question)), { recorded: false, note: OUTSIDE_COORDINATION });
  assert.deepEqual(result(await ask(host, "full", question)), { recorded: false, note: DECISIONS_FULL });
  assert.deepEqual(result(await ask(host, "worker", question)), { recorded: true, note: RAISED });
  assert.deepEqual(result(await ask(host, "lead", question)), { recorded: true, note: raised("The user sees it now, and their answer") });
  assert.deepEqual(result(await ask(host, "far", question)), { recorded: true, note: RAISED });
  assert.equal(host.state().threads.find((thread) => thread.id === "full")?.decisions?.length, MAX_OPEN_DECISIONS);
  assert.equal(host.state().actionError, null);
});

test("a decision that finds its thread out of coordination once the window takes it is told so", async () => {
  const desk = window(team());
  desk.hold();
  const asked = ask(desk.host, "worker", { op: "decision", request: { question: "Ship it?", options: [] } });
  desk.set({ ...desk.host.state(), threads: desk.host.state().threads.map((thread) => thread.id === "worker" ? task("worker") : thread) });
  desk.release();
  assert.deepEqual(result(await asked), { recorded: false, note: OUTSIDE_COORDINATION });
  assert.equal(desk.host.state().threads[1].decisions, undefined);
});

test("a coordinator answers and files away only threads under it, and a word it cannot carry out answers it alone", async () => {
  const decisions = [{ id: "d1", question: "Tabs?", options: [], raisedAt: 1 }];
  const { host } = window(workspace({ threads: [task("lead", { role: "coordinator" }), task("worker", { title: "Worker", parentId: "lead", decisions }), task("alone", { title: "Alone", decisions: [{ ...decisions[0]!, id: "d2" }] })] }));
  assert.equal(refusal(await ask(host, "worker", { op: "answer", decisionId: "d1", answer: "Yes" })), "Only a coordinator does this for its threads.");
  assert.match(refusal(await ask(host, "lead", { op: "answer", decisionId: "d2", answer: "Yes" })), /^No open decision has the ID d2\./);
  assert.equal(refusal(await ask(host, "lead", { op: "resolve", threadId: "alone" })), "\"Alone\" does not work under you.");
  assert.match(refusal(await ask(host, "lead", { op: "resolve", threadId: "worker" })), /still working or waits on an answer/);
  assert.equal(host.state().actionError, null);

  assert.deepEqual(result(await ask(host, "lead", { op: "answer", decisionId: "d1", answer: "Yes" })), { note: "Answered. \"Worker\" carries on with it." });
  assert.equal(host.state().threads[1].decisions?.[0]?.answer, "Yes");
  const idle = window(workspace({ threads: [task("lead", { role: "coordinator" }), task("worker", { title: "Worker", parentId: "lead" })] })).host;
  assert.deepEqual(result(await ask(idle, "lead", { op: "resolve", threadId: "worker" })), { note: "Resolved \"Worker\"." });
  assert.equal(typeof idle.state().threads[1].resolvedAt, "number");
});

test("resolving a thread deletes its checkout only once nothing in it would be lost and no open thread is left there", async () => {
  const worktree = { id: "wt1", root: "/worktrees/wt1", projectId: "p1", workspaceId: "w1", baseCommit: "abc", createdAt: 1, lastUsedAt: 1 };
  const resolving = async (status: WorktreeStatus, others: Thread[] = [], going: Partial<WorkspaceState> = {}) => {
    const { host } = window(workspace({ ...going, worktrees: [worktree], threads: [task("lead", { role: "coordinator" }), task("worker", { title: "Worker", parentId: "lead", worktreeId: "wt1" }), ...others] }));
    const desktop = { listManagedWorktrees: async (root?: string) => [{ id: "wt1", root: root!, repository: "/repo", branch: null, status }] } as unknown as ThreadRequestHost["desktop"];
    const { note } = result(await ask({ ...host, desktop }, "lead", { op: "resolve", threadId: "worker" })) as { note: string };
    return [note, host.state().deletingWorktrees];
  };
  const landed: WorktreeStatus = { changedFiles: 0, comparison: { branch: "main", ahead: 0 } };
  assert.deepEqual(await resolving(landed), ["Resolved \"Worker\". Its worktree is deleted: everything in it had landed.", ["/worktrees/wt1"]]);
  assert.deepEqual(await resolving(landed, [task("reviewer", { parentId: "lead", worktreeId: "wt1" })]), ["Resolved \"Worker\".", []]);
  const server = { backgroundProcesses: { worker: [{ id: "shell", kind: "shell" as const, description: "npm start" }] } };
  assert.deepEqual(await resolving(landed, [], server), ["Resolved \"Worker\". Its worktree stays: something is still running there.", []]);
  assert.deepEqual(await resolving({ ...landed, changedFiles: 2 }), ["Resolved \"Worker\". Its worktree stays: it holds changes no one committed.", []]);
  assert.deepEqual(await resolving({ ...landed, comparison: { branch: "main", ahead: 1 } }), ["Resolved \"Worker\". Its worktree stays: it holds commits that are not in main.", []]);
  assert.deepEqual(await resolving({ ...landed, comparison: null }), ["Resolved \"Worker\".", []]);
});

test("an answer for a thread on a paired computer says whose it is, and a build that cannot hear that is left to the user", async () => {
  const asking = workspace({ threads: [task("far", { title: "Far", remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" }, decisions: [{ id: "d1", question: "Tabs?", options: [], raisedAt: 1 }] })] });
  const reaching = (capabilities: readonly string[]) => {
    const state = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })] });
    const asked: WorkspaceInput[] = [];
    const { host } = window({ ...state, computers: { ...state.computers, name: "Mac", paired: [{ id: "studio", name: "Studio", host: "studio.test", status: "connected", error: null, pairedAt: 1, capabilities, state: asking }] } });
    return { asked, host: { ...host, execute: (input: WorkspaceInput) => { asked.push(input); return host.execute(input); } } };
  };
  const now = reaching(COMPUTER_CAPABILITIES);
  result(await ask(now.host, "lead", { op: "answer", decisionId: "d1", answer: "Yes" }));
  assert.deepEqual(now.asked, [{ type: "decision.answer", taskId: "far", decisionId: "d1", answer: "Yes", sender: { threadId: "lead", title: "Lead", computer: "Mac" } }]);
  const old = reaching(COMPUTER_CAPABILITIES.filter((name) => name !== "command:decision.answer:sender"));
  assert.match(refusal(await ask(old.host, "lead", { op: "answer", decisionId: "d1", answer: "Yes" })), /Leave this one to the user\.$/);
  assert.deepEqual(old.asked, []);
});

test("a coordinator's memory change is answered with what the window saved, and a refusal never reaches the user", async () => {
  const notes = [{ id: "n1", text: "Use Sonnet for docs", at: 1 }];
  const { host } = window(workspace({ threads: [task("lead", { role: "coordinator", memory: { notes, revision: 2, heard: 2 } }), task("solo")] }));
  const memory = (taskId: string, change: Extract<ThreadRequest, { op: "memory" }>["change"]) => ask(host, taskId, { op: "memory", change });
  assert.equal(refusal(await memory("solo", { kind: "remember", text: "Remember this" })), "Only a coordinator keeps a memory.");
  assert.equal(refusal(await memory("ghost", { kind: "remember", text: "Remember this" })), "Only a coordinator keeps a memory.");
  assert.deepEqual(result(await memory("lead", { kind: "remember", text: "  Keep updates short  " })), { note: `Saved as [n3]. ${READ_FROM_NOW}` });
  assert.equal(refusal(await memory("lead", { kind: "remember", text: "   " })), "A note needs some text.");
  for (const text of ["Keep updates to a line", "Keep updates to a line"]) assert.deepEqual(result(await memory("lead", { kind: "edit", noteId: "n3", text })), { note: `Saved as [n3]. ${READ_FROM_NOW}` });
  assert.deepEqual(result(await memory("lead", { kind: "purpose", purpose: "Ship the v2 reader" })), { note: `Purpose set. ${READ_FROM_NOW}` });
  assert.deepEqual(result(await memory("lead", { kind: "purpose", purpose: "Ship the v2 reader" })), { note: `Purpose set. ${READ_FROM_NOW}` });
  assert.deepEqual(result(await memory("lead", { kind: "purpose", purpose: "" })), { note: "Purpose cleared." });
  assert.deepEqual(result(await memory("lead", { kind: "forget", noteId: "n1" })), { note: "Forgot [n1]." });
  assert.equal(refusal(await memory("lead", { kind: "forget", noteId: "n1" })), "No note has the ID n1.");
  const lead: Thread = host.state().threads[0];
  assert.deepEqual(lead.memory?.notes.map((note) => [note.id, note.text]), [["n3", "Keep updates to a line"]]);
  assert.equal(host.state().actionError, null);
});

test("a full memory refuses one more note in the tool's answer", async () => {
  const notes = Array.from({ length: 30 }, (_, index) => ({ id: `n${index + 1}`, text: `Note ${index}`, at: 1 }));
  const { host } = window(workspace({ threads: [task("lead", { role: "coordinator", memory: { notes, revision: 30, heard: 30 } })] }));
  assert.equal(refusal(await ask(host, "lead", { op: "memory", change: { kind: "remember", text: "One more" } })), "Memory holds at most 30 notes. Forget one first.");
  assert.equal(host.state().threads[0].memory?.notes.length, 30);
  assert.equal(host.state().actionError, null);
});

test("while Home only tells the user of threads it did not start, it changes none of them, and can again once the user speaks", async () => {
  const news = { id: "n", kind: "user" as const, text: "- Thread worker finished.", at: 2, origin: { kind: "coordination" as const, news: true as const } };
  const home = (...messages: Thread["messages"]) => workspace({ threads: [task("lead", { role: "coordinator", home: {}, messages }), task("worker", { parentId: "lead" })] });
  const { host, set } = window(home(news));
  assert.match(refusal(await ask(host, "lead", { op: "resolve", threadId: "worker" })), /only tells the user/);
  assert.match(refusal(await ask(host, "lead", { op: "decision", request: { question: "Merge it?", options: [{ label: "Yes" }, { label: "No" }] } })), /only tells the user/);
  assert.equal(host.state().threads.find((thread) => thread.id === "worker")?.resolvedAt, undefined);
  set(home(news, { id: "u", kind: "user", text: "File it away", at: 3 }));
  result(await ask(host, "lead", { op: "resolve", threadId: "worker" }));
  assert.ok(host.state().threads.find((thread) => thread.id === "worker")?.resolvedAt);
});
