import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { TaskDatabase } from "../../src/main/task-database.mts";
import type { PersistedSubagent, PersistedTask } from "../../src/contracts/ipc.ts";
import type { Automation } from "../../src/domain/automation.ts";
import type { Subagent } from "../../src/domain/run.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import type { ThreadStoreData } from "../../src/domain/thread-storage.ts";
import { homeThread } from "../../src/domain/home.ts";
import { threadLastOutputAt, threadCreatedAt, type Thread } from "../../src/domain/thread.ts";
import { persistenceDelta, type PersistenceState } from "../../src/host/workspace-persistence.ts";

function loadDatabase(database: TaskDatabase): ThreadStoreData {
  const loaded = database.load();
  assert.ok(loaded);
  return loaded;
}

const summaryTask: PersistedTask = {
  id: "summary-thread",
  title: "Stored history",
  engine: "codex",
  executionPolicy: "confirm",
  continuationStatus: "none",
  lastChangeSnapshot: { files: [], capturedAt: 1 },
  rankedAt: 100, updatedAt: 100,
};

test("Codex storage cutover preserves Claude data and new Codex history across restarts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-cutover-"));
  const file = path.join(directory, "tasks.sqlite");
  let database = new TaskDatabase(file);
  const claude = { ...summaryTask, id: "claude", engine: "claude" as const, continuation: { provider: "codex" as const, value: "old-shared-id" }, continuationStatus: "available" as const };
  const message: ConversationMessage = { id: "kept", kind: "user", text: "Claude history", at: 10 };
  try {
    database.persist({ tasks: [{ task: summaryTask, messages: [] }, { task: claude, messages: [{ message, index: 0 }] }] });
    database.cutOverCodexThreads();
    const kept = loadDatabase(database).tasks;
    assert.deepEqual(kept.map(({ id }) => id), ["claude"]);
    assert.deepEqual(kept[0].messages, [message]);
    assert.equal(kept[0].continuationStatus, "none");
    database.persist({ tasks: [{ task: { ...summaryTask, id: "private-codex" }, messages: [] }] });
    database.close();
    database = new TaskDatabase(file);
    database.cutOverCodexThreads();
    assert.deepEqual(loadDatabase(database).tasks.map(({ id }) => id).sort(), ["claude", "private-codex"]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup summaries preserve activity and counts while messages load only on demand", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-history-summary-"));
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"));
  const messages: ConversationMessage[] = [
    { id: "first", kind: "user", text: "Hello", at: 10 },
    { id: "answer", kind: "assistant", text: "Answer", at: 20, attachments: ["picture.png"] },
    { id: "quiet", kind: "assistant", text: "Nothing changed", at: 30, withdrawn: true },
  ];
  try {
    database.persist({ tasks: [{ task: summaryTask, messages: messages.map((message, index) => ({ message, index })) }] });
    const summary = database.load({ summariesOnly: true })!;
    assert.deepEqual(summary.unloadedTaskIds, [summaryTask.id]);
    assert.deepEqual(summary.tasks[0].messages, []);
    assert.deepEqual(summary.tasks[0].historySummary, { messageCount: 3, attachmentCount: 1, firstMessageAt: 10, lastAudibleAt: 20 });
    assert.equal(threadCreatedAt(summary.tasks[0]), 10);
    assert.equal(threadLastOutputAt(summary.tasks[0]), 20);
    assert.deepEqual(database.loadThreadMessages(summaryTask.id), messages);

    database.persist({ tasks: [{ task: { ...summaryTask, title: "Renamed before opening" }, messages: [] }] });
    assert.deepEqual(database.loadThreadMessages(summaryTask.id), messages, "a summary-only rename keeps all stored messages");

    const withdrawn = { ...messages[1], withdrawn: true as const, attachments: [] };
    database.persist({ tasks: [{ task: summaryTask, messages: [{ index: 1, message: withdrawn }] }] });
    assert.deepEqual(database.load({ summariesOnly: true })!.tasks[0].historySummary,
      { messageCount: 3, attachmentCount: 0, firstMessageAt: 10, lastAudibleAt: 10 }, "updating a message changes summary counts without duplicating it");
    database.persist({ tasks: [], removedTasks: [summaryTask.id] });
    assert.equal(database.load({ summariesOnly: true }), null);
    assert.throws(() => database.loadThreadMessages(summaryTask.id), /no longer exists/);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("message search matches stored text case-insensitively within the given threads and skips unreadable rows", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-history-search-"));
  const file = path.join(directory, "tasks.sqlite");
  const database = new TaskDatabase(file);
  const message = (id: string, text: string): ConversationMessage => ({ id, kind: "assistant", text, at: 1 });
  try {
    database.persist({ tasks: [
      { task: summaryTask, messages: [{ index: 0, message: message("a", "Found the ÜBER Needle") }, { index: 1, message: message("b", "needle again") }] },
      { task: { ...summaryTask, id: "other" }, messages: [{ index: 0, message: message("c", "Nothing here") }] },
      { task: { ...summaryTask, id: "outside" }, messages: [{ index: 0, message: message("d", "needle") }] },
      { task: { ...summaryTask, id: "broken" }, messages: [{ index: 0, message: message("e", "needle") }] },
    ] });
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE messages SET data = ? WHERE task_id = 'broken'").run("{broken json");
    raw.close();
    assert.deepEqual(database.searchThreadMessages("needle", [summaryTask.id, "other", "broken"]), [summaryTask.id]);
    assert.deepEqual(database.searchThreadMessages("über needle", [summaryTask.id]), [summaryTask.id]);
    assert.deepEqual(database.searchThreadMessages("needle", []), []);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("existing databases gain indexed history metadata and preserve legacy withdrawn messages", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-history-migration-"));
  const file = path.join(directory, "tasks.sqlite");
  const previous = new DatabaseSync(file);
  previous.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE messages (task_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (task_id, id));
  `);
  previous.prepare("INSERT INTO tasks VALUES (?, ?)").run(summaryTask.id, JSON.stringify(summaryTask));
  previous.prepare("INSERT INTO messages VALUES (?, ?, ?, ?)").run(summaryTask.id, "legacy", 0, JSON.stringify({ id: "legacy", kind: "assistant", text: "Quiet reply", at: 5, quiet: true }));
  previous.close();
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const database = new TaskDatabase(file);
      try {
        const summary = database.load({ summariesOnly: true })!.tasks[0];
        assert.deepEqual(summary.historySummary, { messageCount: 1, attachmentCount: 0, firstMessageAt: 5 });
        assert.deepEqual(database.loadThreadMessages(summaryTask.id), [{ id: "legacy", kind: "assistant", text: "Quiet reply", at: 5, withdrawn: true }]);
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unreadable conversation bodies fail hydration without blocking the summary list", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-history-unreadable-"));
  const file = path.join(directory, "tasks.sqlite");
  const database = new TaskDatabase(file);
  try {
    database.persist({ tasks: [{ task: summaryTask, messages: [{ index: 0, message: { id: "broken", kind: "user", text: "Saved", at: 1 } }] }] });
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE messages SET data = ?").run("{broken json");
    raw.close();
    assert.deepEqual(database.load({ summariesOnly: true })!.unloadedTaskIds, [summaryTask.id]);
    assert.throws(() => database.loadThreadMessages(summaryTask.id), SyntaxError);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite task storage appends and updates messages without rewriting the transcript", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"));
  const task: PersistedTask = {
    id: "task-1",
    title: "Render markdown",
    engine: "claude",
    executionPolicy: "confirm",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    rankedAt: 2, updatedAt: 2,
  };
  try {
    database.persist({
      projects: [{ id: "project-1", root: "/work" }],
      lastFolder: "/work",
      tasks: [{ task, messages: [
        { index: 0, message: { id: "user-1", kind: "user", text: "Hello", at: 1 } },
        { index: 1, message: { id: "assistant-1", kind: "assistant", text: "First", at: 2 } },
      ] }],
    });
    database.persist({
      tasks: [{ task: { ...task, updatedAt: 3 }, messages: [
        { index: 1, message: { id: "assistant-1", kind: "assistant", text: "First\nSecond", at: 2 } },
      ] }],
    });

    const loaded = loadDatabase(database);
    assert.equal(loaded.lastFolder, "/work");
    assert.deepEqual(loaded.projects, [{ id: "project-1", root: "/work" }]);
    assert.deepEqual(loaded.tasks[0].messages.map((message) => message.text), ["Hello", "First\nSecond"]);
    assert.equal(loaded.tasks[0].updatedAt, 3);
  } finally {
    database.close();
    database.close();
    await rm(directory, { recursive: true });
  }
});

/** What versions with Start fresh left on disk: the old conversation inside Home's record, and what was said since in rows. */
async function storedSetAside(setAside: Record<string, unknown>, check: (database: TaskDatabase, reopen: () => TaskDatabase) => void) {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-home-"));
  const file = path.join(directory, "tasks.sqlite");
  const open = () => new TaskDatabase(file);
  let database = open();
  const reopen = () => {
    database.close();
    return database = open();
  };
  try {
    const { messages: _none, ...home } = homeThread("home", { engine: "claude", model: "opus", executionPolicy: "confirm" }, 1);
    const stored = { ...home, continuation: { provider: "claude", value: "since" }, continuationStatus: "available", home: { since: 50, setAside } } as PersistedTask;
    database.persist({ tasks: [{ task: stored, messages: [{ index: 0, message: homeSaid("new-1", 60) }, { index: 1, message: homeSaid("new-2", 70) }] }] });
    check(reopen(), reopen);
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
}

function homeSaid(id: string, at: number, attachment?: string): ConversationMessage {
  return { id, kind: "user", text: id, at, ...(attachment ? { attachments: [attachment] } : {}) };
}

const OLD_SESSION = { provider: "claude" as const, value: "old" };

test("a conversation Home had set aside goes back before what was said since, with the session that knows it", async () => {
  const setAside = { messages: [homeSaid("old-1", 10, "/tmp/old.png"), homeSaid("old-2", 20)], engine: "claude", model: "sonnet", executionPolicy: "bypass", continuation: OLD_SESSION, continuationStatus: "available", since: 5 };
  await storedSetAside(setAside, (database, reopen) => {
    const [home] = loadDatabase(database).tasks;
    const ids = ["old-1", "old-2", "new-1", "new-2"];
    assert.deepEqual(home.messages.map(({ id }) => id), ids);
    assert.deepEqual(home.messages.map(({ at }) => at), [10, 20, 60, 70]);
    assert.deepEqual(home.home, { since: 5 });
    assert.deepEqual(home.continuation, OLD_SESSION);
    assert.deepEqual(home.handoff, { after: "old-2" }, "that session is told what it missed");
    assert.deepEqual([home.model, home.executionPolicy], ["opus", "confirm"], "what the user has Home run on since stays");
    assert.deepEqual(database.attachmentPaths(), ["/tmp/old.png"]);
    assert.equal(database.load({ summariesOnly: true })?.tasks[0].historySummary?.messageCount, 4);

    const before: PersistenceState = { threads: [{ ...home, rankedAt: 1 }], subagents: {}, sideChats: [], projects: [], worktrees: [], lastFolder: null };
    database.persist(persistenceDelta(before, { ...before, threads: [{ ...before.threads[0], messages: [...home.messages, homeSaid("new-3", 80)] }] }));
    assert.deepEqual(loadDatabase(reopen()).tasks[0].messages.map(({ id }) => id), [...ids, "new-3"]);
  });
});

test("a set-aside session this build cannot read never costs the messages set aside with it", async () => {
  await storedSetAside({ messages: [homeSaid("old-1", 10)], engine: "unknown-engine", continuationStatus: "available" }, (database) => {
    const [home] = loadDatabase(database).tasks;
    assert.deepEqual(home.messages.map(({ id }) => id), ["old-1", "new-1", "new-2"]);
    assert.equal(home.continuation?.value, "since");
  });
});

test("SQLite task storage keeps subagent activity in rows of its own", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-subagent-database-"));
  const file = path.join(directory, "tasks.sqlite");
  const database = new TaskDatabase(file);
  const task: PersistedTask = {
    id: "task-1",
    title: "Delegate",
    engine: "claude",
    executionPolicy: "confirm",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    rankedAt: 2, updatedAt: 2,
  };
  const subagent: PersistedSubagent = { id: "agent-1", description: "Explore", status: "working", startedAt: 1, model: "claude-sonnet", effort: "high", prompt: "  Exact\nprompt  " };
  try {
    database.persist({
      tasks: [{
        task,
        messages: [],
        subagents: [{ index: 0, subagent }],
        activity: [{ subagentId: "agent-1", index: 0, item: { id: "activity-1", kind: "text", text: "Reading", at: 1 } }],
      }],
    });
    database.persist({
      tasks: [{
        task: { ...task, updatedAt: 3 },
        messages: [],
        subagents: [{ index: 0, subagent: { ...subagent, status: "completed", finishedAt: 4 } }],
        activity: [{ subagentId: "agent-1", index: 1, item: { id: "activity-2", kind: "tool", title: "Grep", text: "hits", at: 2 } }],
      }],
    });

    const loaded = loadDatabase(database);
    assert.deepEqual(loaded.tasks[0].subagents![0].activity, []);
    assert.equal(loaded.tasks[0].subagents![0].status, "completed");
    assert.equal(loaded.tasks[0].subagents![0].model, subagent.model);
    assert.equal(loaded.tasks[0].subagents![0].effort, subagent.effort);
    assert.equal(loaded.tasks[0].subagents![0].prompt, subagent.prompt);
    assert.deepEqual(database.subagentActivity("task-1", "agent-1").map((item) => item.id), ["activity-1", "activity-2"]);
    assert.equal(JSON.parse((new DatabaseSync(file).prepare("SELECT data FROM tasks WHERE id = 'task-1'").get() as { data: string }).data).subagents, undefined);
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
});

test("SQLite task storage lifts subagents out of tasks written before they had rows", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-subagent-migration-"));
  const file = path.join(directory, "tasks.sqlite");
  const legacy = new TaskDatabase(file);
  const task: PersistedTask & { subagents: Subagent[] } = {
    id: "task-1",
    title: "Delegate",
    engine: "claude",
    executionPolicy: "confirm",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    rankedAt: 2, updatedAt: 2,
    subagents: [{
      id: "agent-1",
      description: "Explore",
      status: "completed",
      startedAt: 1,
      finishedAt: 2,
      activity: [{ id: "activity-1", kind: "text", text: "Reading", at: 1 }],
    }],
  };
  legacy.persist({ tasks: [{ task, messages: [] }] });
  legacy.close();

  const database = new TaskDatabase(file);
  try {
    const loaded = loadDatabase(database);
    assert.deepEqual(loaded.tasks[0].subagents, [{ ...task.subagents[0], activity: [] }]);
    assert.deepEqual(database.subagentActivity("task-1", "agent-1"), task.subagents[0].activity);
    assert.equal(JSON.parse((new DatabaseSync(file).prepare("SELECT data FROM tasks WHERE id = 'task-1'").get() as { data: string }).data).subagents, undefined);
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
});

test("SQLite automation storage keeps one row per task and drops unreadable rows", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-automation-database-"));
  const file = path.join(directory, "tasks.sqlite");
  const database = new TaskDatabase(file);
  const automation = {
    id: "automation-1",
    taskId: "task-1",
    prompt: "check whether the PR is approved",
    schedule: "* * * * *",
    paused: false,
    createdAt: 1,
    updatedAt: 2,
    runCount: 0,
  };
  try {
    database.saveAutomation(automation);
    database.saveAutomation({ ...automation, runCount: 7, updatedAt: 9, lastStatus: "succeeded", lastRunAt: 8 });
    database.saveAutomation({ ...automation, id: "automation-2", taskId: "task-2" });

    const stored = database.listAutomations();
    assert.deepEqual(stored.map((row) => row.taskId), ["task-1", "task-2"]);
    assert.equal(stored[0].runCount, 7);
    assert.equal(stored[0].lastStatus, "succeeded");

    database.deleteAutomation("automation-2");
    assert.deepEqual(database.listAutomations().map((row) => row.id), ["automation-1"]);
  } finally {
    database.close();
  }

  const reopened = new TaskDatabase(file);
  try {
    assert.equal(reopened.listAutomations()[0].prompt, "check whether the PR is approved", "automations survive a restart");
    reopened.saveAutomation({ ...automation, id: "automation-3", taskId: "task-3", schedule: 42 } as unknown as Automation);
    assert.deepEqual(reopened.listAutomations().map((row) => row.id), ["automation-1"], "a row with the wrong shape never reaches the scheduler");
  } finally {
    reopened.close();
  }

  const raw = new DatabaseSync(file);
  raw.prepare("INSERT INTO automations (id, task_id, data) VALUES (?, ?, ?)").run("automation-4", "task-4", "{not json");
  raw.close();

  const corrupt = new TaskDatabase(file);
  try {
    assert.deepEqual(corrupt.listAutomations().map((row) => row.id), ["automation-1"], "unparseable JSON is skipped rather than thrown");
  } finally {
    corrupt.close();
    await rm(directory, { recursive: true });
  }
});

test("a project folder inside any of the app's own worktree roots is refused, and the rest of the delta still lands", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const worktreesRoot = path.join(directory, "worktrees");
  const legacyRoot = path.join(directory, "legacy-worktrees");
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"), { worktreesRoots: [worktreesRoot, legacyRoot] });
  const task: PersistedTask = {
    id: "task-1",
    title: "Worktree work",
    engine: "claude",
    executionPolicy: "confirm",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    rankedAt: 2, updatedAt: 2,
  };
  const errors: unknown[][] = [];
  const reportError = console.error;
  console.error = (...args) => { errors.push(args); };
  try {
    database.persist({ projects: [{ id: "project-1", root: "/work" }], lastFolder: "/work", tasks: [{ task, messages: [] }] });

    database.persist({
      projects: [{ id: "project-1", root: path.join(worktreesRoot, "work-9aefd881") }],
      lastFolder: path.join(legacyRoot, "work-9aefd881"),
      tasks: [{ task: { ...task, updatedAt: 3 }, messages: [
        { index: 0, message: { id: "user-1", kind: "user", text: "Still saved", at: 1 } },
      ] }],
    });

    const loaded = loadDatabase(database);
    assert.deepEqual(loaded.projects, [{ id: "project-1", root: "/work" }], "the folder on disk outlives a bad write");
    assert.equal(loaded.lastFolder, "/work", "the root the app used before is refused just the same");
    assert.equal(loaded.tasks[0].updatedAt, 3, "the transcript still saves");
    assert.deepEqual(loaded.tasks[0].messages.map((message) => message.text), ["Still saved"]);
    assert.equal(errors.length, 1, "and the refusal is said out loud");
  } finally {
    console.error = reportError;
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a project folder that merely starts with the worktrees root's name is still allowed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const worktreesRoot = path.join(directory, "worktrees");
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"), { worktreesRoots: [worktreesRoot] });
  try {
    database.persist({ projects: [{ id: "project-1", root: `${worktreesRoot}-mine` }], tasks: [] });
    assert.deepEqual(loadDatabase(database).projects, [{ id: "project-1", root: `${worktreesRoot}-mine` }]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a checkout stored inside its thread is lifted into a record other threads can claim", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const file = path.join(directory, "tasks.sqlite");
  const checkout = { id: "wt1", root: "/worktrees/repo-wt1", workspaceId: "workspace-wt1", baseCommit: "abcdef1", createdAt: 1, lastUsedAt: 2 };
  const stored = {
    id: "task-1",
    title: "Older thread",
    projectId: "project-1",
    engine: "claude",
    executionPolicy: "confirm",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    updatedAt: 2,
    worktree: { ...checkout, enteredAt: 3 },
  };
  try {
    const before = new DatabaseSync(file);
    before.exec("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    before.prepare("INSERT INTO tasks (id, data) VALUES (?, ?)").run(stored.id, JSON.stringify(stored));
    before.close();

    const database = new TaskDatabase(file);
    try {
      database.persist({ projects: [{ id: "project-1", root: "/repo" }], tasks: [] });
      const loaded = loadDatabase(database);

      assert.deepEqual(loaded.worktrees, [{ ...checkout, projectId: "project-1" }], "the checkout is filed under the project its thread was in");
      assert.equal(loaded.tasks[0].worktreeId, "wt1");
      assert.equal(loaded.tasks[0].worktreeEnteredAt, 3, "the fork the thread had already made stays with the thread");
      assert.equal("worktree" in loaded.tasks[0], false);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite task storage keeps what a thread's runs found, and which of its messages were withdrawn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"));
  const task: PersistedTask = {
    id: "task-1",
    title: "Poll Datadog",
    engine: "claude",
    executionPolicy: "autonomous",
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    findings: [{ id: "finding-1", headline: "Checkout is returning 5xx", key: "checkout", at: 30 }],
    rankedAt: 31, updatedAt: 31,
  };
  try {
    database.persist({ tasks: [{ task, messages: [
      { index: 0, message: { id: "label", kind: "user", text: "Poll", detail: "Automation run #2", withdrawn: true, at: 10 } },
      { index: 1, message: { id: "reply", kind: "assistant", text: "Nothing new", quiet: true, at: 11 } as unknown as ConversationMessage },
    ] }] });

    const [loaded] = loadDatabase(database).tasks;
    assert.ok(loaded);
    assert.deepEqual(loaded.findings, task.findings);
    assert.deepEqual(loaded.messages.map((message) => message.withdrawn), [true, true], "the second was stored under the older name and reads back withdrawn");
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
});

test("SQLite task storage names every image its messages still carry, once each", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aicodingtool-task-database-"));
  const database = new TaskDatabase(path.join(directory, "tasks.sqlite"));
  const task: PersistedTask = { ...summaryTask, id: "task-1", engine: "claude" };
  try {
    database.persist({ tasks: [{ task, messages: [
      { index: 0, message: { id: "first", kind: "user", text: "Look", attachments: ["/data/attachments/a.png", "/data/attachments/b.png"], at: 10 } },
      { index: 1, message: { id: "second", kind: "user", text: "Again", attachments: ["/data/attachments/a.png"], at: 11 } },
      { index: 2, message: { id: "third", kind: "assistant", text: "Seen", at: 12 } },
    ] }] });
    assert.deepEqual(database.attachmentPaths().sort(), ["/data/attachments/a.png", "/data/attachments/b.png"]);
    database.persist({ removedTasks: ["task-1"], tasks: [] });
    assert.deepEqual(database.attachmentPaths(), []);
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
});
