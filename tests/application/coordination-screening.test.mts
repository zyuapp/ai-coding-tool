import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { sidebarLists } from "../../src/application/sidebar-lists.ts";
import { createSentMessage } from "../../src/domain/conversation.ts";
import { SCREENING_MS } from "../../src/domain/coordination.ts";
import { THREAD_STORE_VERSION } from "../../src/domain/thread-storage.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { activeRun, correlatedRunEvent, effectAt, effectOf, required, task, workspace } from "./workspace-reducer-fixtures.mts";

/** What a coordinator's threads need, which it looks at before the user is asked. */

const PROJECTLESS = { id: "projectless", kind: "projectless" as const, root: "/tmp" };
const lead = (overrides: Partial<Thread> = {}) => task("lead", { role: "coordinator", title: "Lead", ...overrides });
const FROM_LEAD = { kind: "thread" as const, threadId: "lead", title: "Lead" };
const worker = (overrides: Partial<Thread> = {}) => task("worker", { parentId: "lead", title: "Worker", messages: [createSentMessage({ text: "Do it", origin: FROM_LEAD })], ...overrides });
const ASKS: WorkspaceInput = { type: "coordination.decision-raised", taskId: "worker", decisionId: "d1", request: { question: "Tabs or spaces?", options: [{ label: "Tabs", recommended: true }, { label: "Spaces" }] } };

/** The worker mid-turn, on its coordinator's word unless the user's own message started it. */
function working(overrides: Partial<WorkspaceState> = {}, run: { usersOwn?: true } = {}): WorkspaceState {
  return workspace({ notifications: true, currentId: "lead", threads: [lead(), worker()], activeRuns: { worker: activeRun("worker", "run-w", run) }, runStatuses: { worker: "running" }, ...overrides });
}

const headlines = ({ effects }: WorkspaceTransition) => effects.flatMap((effect) => effect.type === "announce-thread" ? [effect.notice.headline] : []);
const leadIn = (state: WorkspaceState) => required(state.threads.find((thread) => thread.id === "lead"));
/** What the user is shown as theirs: the Needs-you card, the thread's card, and the sidebar's lines. */
function shown(state: WorkspaceState) {
  const { coordination } = deriveView({ ...state, currentId: "lead" });
  const lines = sidebarLists({ sections: {} as never, activityProject: null, startingProposals: [] }, [], state.threads, new Set(), new Set()).waitingLines;
  return { decisions: coordination.decisions.length, status: coordination.members[0]?.status, lines: [...lines.keys()] };
}

/** The coordinator's wake under way, having heard its notes. */
function hearing(transition: WorkspaceTransition): WorkspaceState {
  const { pendingId } = effectAt(transition, "resolve-run-workspace");
  return reduce(transition.state, { type: "run.resolved", pendingId, workspace: PROJECTLESS }).state;
}

function ends(state: WorkspaceState, taskId: string, status: "succeeded" | "failed" | "cancelled" = "succeeded", message?: string): WorkspaceTransition {
  const run = required(state.activeRuns[taskId]);
  return reduce(state, correlatedRunEvent(taskId, run.runId, run.sequence + 1, { type: "run.status", status, ...(message ? { message } : {}) }));
}

test("a thread's question wakes its coordinator while it still works, and is the user's only once that turn leaves it open", () => {
  const asked = reduce(working(), ASKS);
  assert.deepEqual(headlines(asked), []);
  assert.deepEqual(shown(asked.state), { decisions: 0, status: "working", lines: [] });
  const blocked = reduce(hearing(asked), { type: "coordination.reported", taskId: "worker", state: "blocked", summary: "Waiting on tabs or spaces" });
  assert.equal(blocked.result?.ok && blocked.result.answer?.recorded, false, "the question already says it waits");
  const finished = ends(blocked.state, "worker");
  assert.deepEqual(shown(finished.state), { decisions: 0, status: "screening", lines: [] });

  const left = ends(finished.state, "lead");
  assert.deepEqual(headlines(left), ["Needs you: Tabs or spaces?"], "said once, as the thread asked it");
  assert.deepEqual(shown(left.state), { decisions: 1, status: "asking", lines: ["lead", "worker"] });
  assert.equal(leadIn(left.state).screening, undefined);
  assert.deepEqual(Object.keys(left.state.pendingRuns), [], "the thread's turn ending on that question is no news of its own");
});

test("a thread told to carry on with a question still open is heard when that turn ends", () => {
  const decisions = [{ id: "d1", question: "Tabs or spaces?", options: [], raisedAt: 1 }];
  const over = ends(working({ threads: [lead(), worker({ decisions, messages: [createSentMessage({ text: "Do the docs meanwhile", origin: FROM_LEAD })] })] }), "worker");
  assert.match(required(Object.values(over.state.pendingRuns)[0]).text, /"Worker" ended its turn/);
});

test("a question its coordinator answers never reaches the user, and the thread hears whose answer it is", () => {
  const heard = hearing(reduce(working(), ASKS));
  const answered = reduce(heard, { type: "decision.answer", taskId: "worker", decisionId: "d1", answer: "Tabs, as the style guide says", from: "lead" });
  const steer = effectOf(answered, "send-run-command").command;
  assert.match(steer.type === "steer" ? steer.prompt : "", /Message from the thread "Lead" \[lead\], not from the user:\s+Answer to "Tabs or spaces\?": Tabs, as the style guide says/);
  const done = ends(answered.state, "lead");
  assert.deepEqual(headlines(done), []);
  assert.deepEqual(shown(done.state), { decisions: 0, status: "working", lines: [] });
  assert.equal(leadIn(done.state).screening, undefined);
});

test("a coordinator closing a decision of its own that the user answered in the chat sends itself nothing", () => {
  const state = workspace({ threads: [lead({ decisions: [{ id: "d1", question: "Ship?", options: [], raisedAt: 1 }] })], activeRuns: { lead: activeRun("lead", "run-l") } });
  const closed = reduce(state, { type: "decision.answer", taskId: "lead", decisionId: "d1", answer: "Yes", from: "lead" });
  assert.equal(leadIn(closed.state).decisions?.[0]?.answer, "Yes");
  assert.deepEqual([closed.effects.filter((effect) => effect.type === "send-run-command"), closed.state.queuedMessages.lead ?? []], [[], []]);
});

test("a question raised in a turn the user started goes straight to them", () => {
  const asked = reduce(working({}, { usersOwn: true }), ASKS);
  assert.deepEqual(headlines(asked), ["Needs you: Tabs or spaces?"]);
  assert.deepEqual([shown(asked.state).decisions, Object.keys(asked.state.pendingRuns)], [1, []]);
});

test("a coordinator busy with something else keeps a question only so long, and one the user stops keeps it no longer", () => {
  const busy = working();
  const asked = reduce({ ...busy, activeRuns: { ...busy.activeRuns, lead: activeRun("lead", "run-l") } }, ASKS);
  const until = required(leadIn(asked.state).screening?.[0]).until;
  assert.equal(effectOf(asked, "schedule-coordination-wake").at, until);
  const waiting = reduce(asked.state, { type: "coordination.due", at: until - 1 });
  assert.deepEqual([headlines(waiting), shown(waiting.state).decisions], [[], 0]);
  assert.deepEqual(headlines(reduce(asked.state, { type: "coordination.due", at: until })), ["Needs you: Tabs or spaces?"]);
  assert.deepEqual(headlines(ends(asked.state, "lead", "cancelled")), ["Needs you: Tabs or spaces?"]);
});

test("a coordinator waiting out a usage limit keeps nothing from the user", () => {
  const limit = { window: "session" as const, resetsAt: Date.now() + SCREENING_MS, pausedAt: 1 };
  assert.deepEqual(headlines(reduce(working({ threads: [lead({ limitPause: limit }), worker()] }), ASKS)), ["Needs you: Tabs or spaces?"]);
});

test("a question the coordinator heard before the app quit is the user's once it is back", () => {
  const { threads } = hearing(reduce(working(), ASKS));
  const restored = reduce(workspace({ notifications: true }), { type: "store.loaded", data: { version: THREAD_STORE_VERSION, tasks: threads, projects: [], worktrees: [], lastFolder: null } });
  assert.equal(shown(restored.state).decisions, 1);
});

test("a thread left blocked or failed is its coordinator's to look at first, then the user's in its own words", () => {
  const blocked = ends(reduce(working(), { type: "coordination.reported", taskId: "worker", state: "blocked", summary: "No push rights" }).state, "worker");
  const failed = ends(working(), "worker", "failed", "The tool crashed");
  for (const [stuck, headline, status] of [[blocked, "Blocked: No push rights", "blocked"], [failed, "The tool crashed", "failed"]] as const) {
    assert.deepEqual(headlines(stuck), []);
    assert.deepEqual(shown(stuck.state), { decisions: 0, status: "screening", lines: [] });
    const heard = hearing(stuck);
    const left = ends(heard, "lead");
    assert.deepEqual(headlines(left), [headline]);
    assert.deepEqual(shown(left.state), { decisions: 0, status, lines: ["lead"] });

    const resolved = reduce(heard, { type: "task.resolve", taskId: "worker" }).state;
    assert.deepEqual(headlines(ends(resolved, "lead")), [], "the coordinator dealt with it");
    const retried = reduce(heard, { type: "task.send", taskId: "worker", text: "Try again", from: "lead" }).state;
    const over = ends(retried, "lead");
    assert.deepEqual([headlines(over), leadIn(over.state).screening], [[], undefined], "the thread is working on it again");
  }
});

test("a coordinator woken by its threads posts to the desktop only once none of them has more to come", () => {
  const news = createSentMessage({ text: "\"Worker\" ended its turn.", origin: { kind: "coordination" } });
  const reply = { id: "r", kind: "assistant" as const, text: "Docs are in.", at: 2 };
  const woken = working({ threads: [lead({ messages: [news, reply] }), worker()] });
  const during = { ...woken, activeRuns: { ...woken.activeRuns, lead: activeRun("lead", "run-l", { messagesBefore: 1 }) } };
  assert.deepEqual(headlines(ends(during, "lead")), [], "the worker is still working");
  assert.deepEqual(headlines(ends({ ...during, activeRuns: { lead: during.activeRuns.lead } }, "lead")), ["Docs are in."]);
  const asked = { ...during, threads: [lead({ messages: [news, reply, createSentMessage({ text: "How is it going?" })] }), worker()] };
  assert.deepEqual(headlines(ends(asked, "lead")), ["Docs are in."], "the user wrote to it meanwhile");
});
