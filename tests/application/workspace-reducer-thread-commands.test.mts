import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { ChangedFilesResult } from "../../src/contracts/ipc.ts";
import { isHome } from "../../src/domain/home.ts";
import type { ThreadStoreData } from "../../src/domain/thread-storage.ts";
import { EMPTY_DOCK } from "../../src/application/workspace-dock.ts";
import { task, workspace, activeRun, automation, effectAt, heldWorktree, inside, PROJECT, required, run } from "./workspace-reducer-fixtures.mts";

test("archiving a thread retires its automation and cancels a run still going", () => {
  const state = workspace({
    threads: [task("task-a"), task("task-b")],
    automations: [automation("task-a"), automation("task-b")],
    activeRuns: { "task-b": activeRun("task-b", "run-b") },
  });

  const archived = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.deepEqual(archived.effects, [{ type: "automation.delete", taskId: "task-a" }]);
  assert.ok(archived.state.threads[0].archivedAt);

  const running = reduce(state, { type: "task.archive", taskId: "task-b" });
  assert.deepEqual(running.effects, [
    { type: "automation.delete", taskId: "task-b" },
    { type: "send-run-command", command: { type: "cancel", taskId: "task-b", runId: "run-b" } },
    { type: "send-run-command", command: { type: "archive", taskId: "task-b", channel: "main", archived: true } },
  ]);
  assert.ok(running.state.threads[1].archivedAt);
});

test("archiving asks first: the prompt opens on a thread, Cancel closes it, and only confirming archives", () => {
  const state = workspace({
    threads: [task("task-a"), task("task-b")],
    activeRuns: { "task-b": activeRun("task-b", "run-b") },
    openMenu: "thread:task-a",
  });

  const asked = reduce(state, { type: "view.archive-prompt", threadId: "task-a" });
  assert.equal(asked.state.archivePrompt, "task-a");
  assert.equal(asked.state.openMenu, null, "the menu that asked closes");
  assert.deepEqual(asked.effects, []);
  assert.equal(asked.state.threads[0].archivedAt, undefined);
  assert.deepEqual(deriveView(asked.state).archivePrompt, { taskId: "task-a", title: "task-a", running: false });
  assert.equal(deriveView(reduce(state, { type: "view.archive-prompt", threadId: "task-b" }).state).archivePrompt?.running, true, "a running thread says its run stops");

  const cancelled = reduce(asked.state, { type: "view.archive-prompt", threadId: null });
  assert.equal(cancelled.state.archivePrompt, null);
  assert.equal(cancelled.state.threads[0].archivedAt, undefined);
  assert.equal(deriveView(cancelled.state).archivePrompt, null);

  const confirmed = reduce(asked.state, { type: "view.archive-confirm" });
  assert.equal(confirmed.state.archivePrompt, null);
  assert.ok(confirmed.state.threads[0].archivedAt);
  assert.equal(confirmed.state.threads[1].archivedAt, undefined);

  assert.equal(reduce(state, { type: "view.archive-confirm" }).state, state, "with nothing asked, confirming does nothing");
  assert.equal(reduce(state, { type: "view.archive-prompt", threadId: "ghost" }).state, state, "a thread that is not there is not asked about");
});

test("an agent's archive acts at once, and closes a question asked about the same thread", () => {
  const state = workspace({ threads: [task("task-a"), task("task-b")] });
  const direct = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.ok(direct.state.threads[0].archivedAt);
  assert.equal(direct.state.archivePrompt, null);

  const asked = reduce(state, { type: "view.archive-prompt", threadId: "task-a" }).state;
  const archived = reduce(asked, { type: "task.archive", taskId: "task-a" }).state;
  assert.equal(archived.archivePrompt, null);
  const restored = reduce(archived, { type: "task.restore", taskId: "task-a" }).state;
  assert.equal(deriveView(restored).archivePrompt, null, "restoring does not bring the question back");
  assert.equal(reduce(state, { type: "view.archive-prompt", threadId: "task-a" }).state.archivePrompt, "task-a");
  assert.equal(reduce(archived, { type: "view.archive-prompt", threadId: "task-a" }).state.archivePrompt, null, "an archived thread is not asked about");
});

test("restoring an archived task returns it to the sidebar and leaves its automation retired", () => {
  const archived = reduce(workspace({ threads: [task("task-a")], automations: [automation("task-a")] }), { type: "task.archive", taskId: "task-a" });
  const restored = reduce(archived.state, { type: "task.restore", taskId: "task-a" });

  assert.equal(restored.state.threads[0].archivedAt, undefined);
  assert.deepEqual(restored.effects, []);
  assert.deepEqual(deriveView(restored.state).orderedThreads.map((item) => item.id), ["task-a"]);
  assert.equal(reduce(restored.state, { type: "task.restore", taskId: "task-a" }).state, restored.state);
});

test("archiving and restoring a thread files its engine session away and back, but never the session a copy inherited", () => {
  const continuation = { provider: "codex", value: "codex-thread" };
  const state = workspace({ threads: [
    { ...task("task-a"), continuation, continuationStatus: "available" },
    { ...task("task-copy"), continuation, continuationStatus: "available", inheritedContinuation: true },
  ] });
  const filing = (effects: ReturnType<typeof reduce>["effects"]) => effects.filter((effect) => effect.type === "send-run-command" && effect.command.type === "archive");

  const archived = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.deepEqual(filing(archived.effects), [{ type: "send-run-command", command: { type: "archive", taskId: "task-a", channel: "main", continuation, archived: true } }]);
  const restored = reduce(archived.state, { type: "task.restore", taskId: "task-a" });
  assert.deepEqual(restored.effects, [{ type: "send-run-command", command: { type: "archive", taskId: "task-a", channel: "main", continuation, archived: false } }]);

  const copy = reduce(state, { type: "task.archive", taskId: "task-copy" });
  assert.deepEqual(filing(copy.effects), []);
  assert.deepEqual(reduce(copy.state, { type: "task.restore", taskId: "task-copy" }).effects, []);
  const runningCopy = reduce({ ...state, activeRuns: { "task-copy": activeRun("task-copy", "run-copy") } }, { type: "task.archive", taskId: "task-copy" });
  assert.deepEqual(filing(runningCopy.effects), [{ type: "send-run-command", command: { type: "archive", taskId: "task-copy", channel: "main", archived: true } }], "only a session of the copy's own is filed");
});

test("archiving a side chat files its session on the side channel its runs take", () => {
  const continuation = { provider: "codex", value: "codex-chat" };
  const state = workspace({ threads: [task("task-a"), { ...task("chat"), continuation, continuationStatus: "available" }], sideChats: [{ id: "chat", sourceThreadId: "task-a", error: null }] });

  const archived = reduce(state, { type: "task.archive", taskId: "chat" });
  assert.deepEqual(archived.effects.filter((effect) => effect.type === "send-run-command"), [
    { type: "send-run-command", command: { type: "archive", taskId: "chat", channel: "side", continuation, archived: true } },
  ]);
});

test("archiving a thread closes its pages but keeps their records and its shells, and showing it again reopens them", () => {
  const page = (id: string, loading: boolean) => ({ id, url: `https://example.com/${id}`, title: id, loading, canGoBack: false, canGoForward: false });
  const state = workspace({ currentId: "task-a", threads: [task("task-a"), task("task-b")], docks: {
    "task-a": { ...EMPTY_DOCK, open: true, tab: "one", browserTabId: "one", browserTabs: [page("one", true), page("two", false)], terminals: [{ id: "shell", cwd: "/repo", title: "Shell", taskId: "task-a", status: "running" }], terminalId: "shell" },
  } });

  const archived = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.deepEqual(archived.effects.filter((effect) => effect.type === "browser.close" || effect.type.startsWith("terminal.")), [
    { type: "browser.close", tabId: "one" },
    { type: "browser.close", tabId: "two" },
  ]);
  assert.deepEqual(archived.state.docks["task-a"].browserTabs, [page("one", false), page("two", false)]);
  assert.deepEqual(archived.state.docks["task-a"].terminals.map((terminal) => terminal.id), ["shell"]);

  const restored = reduce(archived.state, { type: "task.restore", taskId: "task-a" });
  const shown = reduce(restored.state, { type: "task.select", taskId: "task-a" });
  assert.ok(shown.effects.some((effect) => effect.type === "browser.open" && effect.tabId === "one" && effect.url === "https://example.com/one"));
  assert.ok(shown.effects.some((effect) => effect.type === "browser.show" && effect.tabId === "one"));
});

test("archiving a thread from its side chat keeps the page the panel is showing", () => {
  const page = (id: string) => ({ id, url: `https://example.com/${id}`, title: id, loading: true, canGoBack: false, canGoForward: false });
  const state = workspace({ currentId: "chat", threads: [task("task-a"), task("chat")], sideChats: [{ id: "chat", sourceThreadId: "task-a", error: null }], docks: {
    "task-a": { ...EMPTY_DOCK, open: true, tab: "one", browserTabId: "one", browserTabs: [page("one"), page("two")] },
  } });

  const archived = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.deepEqual(archived.effects.filter((effect) => effect.type.startsWith("browser.") && effect.type !== "browser.permissions"), [{ type: "browser.close", tabId: "two" }]);
  assert.deepEqual(archived.state.docks["task-a"].browserTabs.map((tab) => tab.loading), [true, false]);
});

test("archiving a thread keeps every page while one of its side chats is still running", () => {
  const page = (id: string) => ({ id, url: `https://example.com/${id}`, title: id, loading: true, canGoBack: false, canGoForward: false });
  const state = workspace({ currentId: "task-b", threads: [task("task-a"), task("chat"), task("task-b")], sideChats: [{ id: "chat", sourceThreadId: "task-a", error: null }], activeRuns: { chat: activeRun("chat", "run-chat") }, docks: {
    "task-a": { ...EMPTY_DOCK, open: true, tab: "one", browserTabId: "one", browserTabs: [page("one"), page("two")] },
  } });

  const archived = reduce(state, { type: "task.archive", taskId: "task-a" });
  assert.deepEqual(archived.effects.filter((effect) => effect.type === "browser.close"), []);
  assert.deepEqual(archived.state.docks["task-a"].browserTabs.map((tab) => tab.loading), [true, true]);
});

test("clearing the archive deletes every archived task at once", () => {
  const state = workspace({ threads: [task("kept"), task("archived-a", { archivedAt: 5 }), task("archived-b", { archivedAt: 6 })], currentId: "archived-a" });
  const cleared = reduce(state, { type: "task.clear-archive" });

  assert.deepEqual(cleared.state.threads.map((item) => item.id), ["kept"]);
  assert.equal(cleared.state.currentId, null);
  assert.equal(reduce(cleared.state, { type: "task.clear-archive" }).state, cleared.state);
});

test("a load drops archived tasks past the retention window and keeps the rest", () => {
  const day = 86_400_000;
  const loaded = reduce(workspace(), {
    type: "store.loaded",
    data: {
      version: 2,
      projects: [],
      worktrees: [],
      lastFolder: null,
      tasks: [
        task("kept"),
        task("recent", { archivedAt: Date.now() - 4 * day }),
        task("expired", { archivedAt: Date.now() - 6 * day }),
      ],
    },
  });

  assert.deepEqual(loaded.state.threads.flatMap((item) => isHome(item) ? [] : [item.id]), ["kept", "recent"]);
  assert.deepEqual(deriveView(loaded.state).archivedThreads.map((item) => item.id), ["recent"]);
});

/** The store is read while the window is already up, so everything below happens before it answers. */
const STORE_ANSWER: ThreadStoreData = { version: 2, tasks: [task("stored")], projects: [], worktrees: [], lastFolder: null };

test("a load lands a session that has gone nowhere on the newest thread", () => {
  const loaded = reduce(workspace(), { type: "store.loaded", data: STORE_ANSWER });

  assert.equal(loaded.state.currentId, "stored");
  assert.deepEqual(loaded.state.history, ["stored"]);
});

test("nothing is empty until the store has answered, whatever it answers", () => {
  assert.equal(workspace().restored, false);
  assert.equal(reduce(workspace(), { type: "store.loaded", data: STORE_ANSWER }).state.restored, true);
  assert.equal(reduce(workspace(), { type: "store.absent" }).state.restored, true);
  assert.equal(reduce(workspace(), { type: "store.failed", message: "unreadable" }).state.restored, true);
});

test("threads this build cannot read are counted until the notice is closed", () => {
  const loaded = reduce(workspace(), { type: "store.loaded", data: STORE_ANSWER, hiddenTasks: 49 });
  assert.equal(loaded.state.hiddenThreads, 49);
  assert.equal(deriveView(loaded.state).hiddenThreads, 49);

  const dismissed = reduce(loaded.state, { type: "view.dismiss-hidden-tasks" });
  assert.equal(dismissed.state.hiddenThreads, 0);
  assert.deepEqual(dismissed.state.threads, loaded.state.threads, "closing the notice keeps the threads that did load");
});

test("a draft typed before the load is still there, and still where it was typed, after", () => {
  const typed = run(workspace(), [
    { type: "view.set-prompt", prompt: "the first message after a restart" },
    { type: "annotation.add", quote: "your earlier words", note: "this bit" },
  ]);
  const key = Object.keys(typed.prompts)[0];

  const arrived = reduce(typed, { type: "store.loaded", data: STORE_ANSWER }).state;
  assert.equal(arrived.prompts[key], "the first message after a restart");
  assert.equal(arrived.annotations[key].length, 1);
  assert.equal(arrived.currentId, null, "the store never moves a session that has already been typed into");
});

test("a send waiting on its workspace survives the load, and still starts its run", () => {
  const typed = run(workspace(), [{ type: "view.set-prompt", prompt: "the first message after a restart" }]);
  const sending = reduce(typed, { type: "task.send", attachments: [] });
  const { pendingId } = effectAt(sending, "resolve-run-workspace");

  const arrived = reduce(sending.state, { type: "store.loaded", data: STORE_ANSWER });
  assert.deepEqual(Object.keys(arrived.state.pendingRuns), [pendingId], "the run on its way out is not the store's to drop");

  const started = reduce(arrived.state, { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  const [effect] = started.effects;
  assert.equal(effect.type, "start-run");
  assert.equal(effect.command.prompt, "the first message after a restart");
});

test("a run already going survives the load, and keeps reporting into its thread", () => {
  const sending = reduce(run(workspace(), [{ type: "view.set-prompt", prompt: "Look at the annotations" }]), { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  const { taskId, runId } = effectAt(started, "start-run").command;

  const arrived = reduce(started.state, { type: "store.loaded", data: STORE_ANSWER }).state;
  assert.ok(arrived.threads.some((item) => item.id === taskId), "a thread started before the answer is not in it");
  assert.equal(arrived.activeRuns[taskId]?.runId, runId);

  const replied = reduce(arrived, { type: "run.event", event: { type: "assistant.delta", taskId, runId, sequence: 1, messageId: "reply", text: "On it" } });
  assert.equal(required(required(replied.state.threads.find((item) => item.id === taskId)).messages.at(-1)).text, "On it");
});

test("changed files from a superseded run never overwrite the snapshot", () => {
  const state = workspace({ threads: [task("task-a")], lastRunIds: { "task-a": "run-2" } });
  const stale = reduce(state, { type: "environment.updated", workspaceId: "workspace-1", taskId: "task-a", runId: "run-1", result: { status: "available", files: ["stale"], branch: "old", baseline: null, additions: 0, deletions: 0 } });
  assert.equal(stale.state.threads, state.threads);
  assert.equal(required(stale.state.environments["workspace-1"]).status, "available", "the checkout itself is worth recording whoever asked");

  const current = reduce(state, { type: "environment.updated", workspaceId: "workspace-1", taskId: "task-a", runId: "run-2", result: { status: "available", files: ["fresh"], branch: "main", baseline: null, additions: 1, deletions: 0 } });
  assert.deepEqual(current.state.threads[0].lastChangeSnapshot.files, ["fresh"]);
});

test("an unchanged environment refresh does not rewrite the workspace or task", () => {
  const result: ChangedFilesResult = { status: "available", files: [" M src/App.tsx"], branch: "main", baseline: "origin/main", additions: 2, deletions: 1 };
  const state = workspace({
    threads: [task("task-a", { lastChangeSnapshot: { files: [...result.files], capturedAt: 1 } })],
    environments: { "workspace-1": result },
  });

  const unchanged = reduce(state, { type: "environment.updated", workspaceId: "workspace-1", taskId: "task-a", result: { ...result, files: [...result.files] } });
  assert.equal(unchanged.state, state);

  const movedBranch = reduce(state, { type: "environment.updated", workspaceId: "workspace-1", taskId: "task-a", result: { ...result, branch: "feature" } });
  assert.notEqual(movedBranch.state, state);
  assert.equal(movedBranch.state.threads, state.threads, "environment details do not rewrite an unchanged task snapshot");
  const environment = required(movedBranch.state.environments["workspace-1"]);
  assert.equal(environment.status, "available");
  assert.equal(environment.status === "available" && environment.branch, "feature");
});

const READ: ChangedFilesResult = { status: "available", files: [" M src/App.tsx"], branch: "main", baseline: "origin/main", additions: 2, deletions: 1 };
const CHECKOUT = required(PROJECT.workspaceId);

test("a checkout answering never takes the answer off the checkout on screen", () => {
  const tree = heldWorktree("wt1");
  const state = workspace({
    projects: [PROJECT],
    ...inside(tree, [task("task-b", { projectId: PROJECT.id })]),
    currentId: "task-a",
    activeRuns: { "task-b": activeRun("task-b", "run-1") },
    lastRunIds: { "task-b": "run-1" },
  });
  const both = { ...state, threads: [task("task-a", { projectId: PROJECT.id }), ...state.threads] };

  const seeded = reduce(both, { type: "environment.updated", workspaceId: CHECKOUT, result: READ });
  assert.equal(deriveView(seeded.state).environment, READ);

  const elsewhere = reduce(seeded.state, {
    type: "environment.updated",
    workspaceId: tree.workspaceId,
    taskId: "task-b",
    runId: "run-1",
    result: { status: "available", files: [], branch: "feature", baseline: "origin/main", additions: 0, deletions: 0 },
  });

  const view = deriveView(elsewhere.state);
  assert.equal(view.workspaceId, CHECKOUT);
  assert.equal(view.environment, READ, "the thread in front keeps the answer about its own checkout");
  assert.equal(required(elsewhere.state.environments[tree.workspaceId]).status, "available", "and the other checkout has its own");
});

test("a thread returned to shows what Git last said while the new read runs", () => {
  const tree = heldWorktree("wt1");
  const state = workspace({
    projects: [PROJECT],
    ...inside(tree, [task("task-b", { projectId: PROJECT.id })]),
    currentId: "task-a",
  });
  const both = { ...state, threads: [task("task-a", { projectId: PROJECT.id }), ...state.threads] };
  const read = reduce(both, { type: "environment.updated", workspaceId: CHECKOUT, result: READ }).state;

  const away = reduce(read, { type: "task.select", taskId: "task-b" }).state;
  assert.equal(deriveView(away).environment, null, "a checkout nothing has read yet says nothing");

  const back = reduce(away, { type: "task.select", taskId: "task-a" }).state;
  assert.equal(deriveView(back).environment, READ);
});

test("an answer is forgotten once its checkout is gone", () => {
  const tree = heldWorktree("wt1");
  const state = workspace({
    projects: [PROJECT],
    ...inside(tree, [task("task-a", { projectId: PROJECT.id })]),
    currentId: "task-a",
    environments: { [tree.workspaceId]: READ },
  });

  const deleted = reduce(state, {
    type: "worktree.deleted",
    worktreeId: tree.id,
    root: tree.root,
    snapshot: { commit: null, shortCommit: null, ref: null },
  });
  assert.equal(deleted.state.environments[tree.workspaceId], undefined);
});

test("an answer about a checkout the app no longer has is not kept", () => {
  const state = workspace({
    projects: [PROJECT],
    threads: [task("task-a", { projectId: PROJECT.id })],
    currentId: "task-a",
    environments: { "worktree-gone": READ },
  });

  const read = reduce(state, { type: "environment.updated", workspaceId: CHECKOUT, result: READ });
  assert.deepEqual(Object.keys(read.state.environments), [CHECKOUT]);
});

test("a role is given to a thread, swapped, and taken off again", () => {
  const state = workspace({ threads: [task("task-a")] });

  const reviewer = reduce(state, { type: "task.set-role", taskId: "task-a", role: "reviewer" });
  assert.equal(reviewer.state.threads[0].role, "reviewer");
  assert.deepEqual(reviewer.effects, []);
  assert.equal(reduce(reviewer.state, { type: "task.set-role", taskId: "task-a", role: "reviewer" }).state, reviewer.state, "the same role again changes nothing");

  const coordinator = reduce(reviewer.state, { type: "task.set-role", taskId: "task-a", role: "coordinator" });
  assert.equal(coordinator.state.threads[0].role, "coordinator");

  const cleared = reduce(coordinator.state, { type: "task.set-role", taskId: "task-a", role: null });
  assert.equal("role" in cleared.state.threads[0], false, "taking the role off leaves no key behind");
  assert.equal(reduce(state, { type: "task.set-role", taskId: "missing", role: "reviewer" }).state, state);
});
