import { DatabaseSync, type StatementSync } from "node:sqlite";
import path from "node:path";
import type { TaskStoreDelta } from "../contracts/ipc.js";
import { isAutomation, type Automation } from "../domain/automation.js";
import type { Subagent, SubagentActivity } from "../domain/run.js";
import type { ConversationMessage } from "../domain/conversation.js";
import type { Project } from "../domain/project.js";
import { parseStoredConversationMessages, validateThreadStoreData, withSetAsideRejoined, type ThreadStoreData } from "../domain/thread-storage.js";
import type { Thread } from "../domain/thread.js";
import type { LoadedTaskStore } from "../contracts/ipc.js";
import { isWorktree, type Worktree } from "../domain/worktree.js";

/** Automations are read while the app boots, so one unreadable row must not take the window with it. */
function parseAutomationRow(data: string): Automation | null {
  try {
    const parsed = JSON.parse(data) as unknown;
    return isAutomation(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A project folder can never be a checkout the app made for a thread, under any root it has used. */
export function projectRootsAreOwn(projects: Array<{ root: string }>, worktreesRoots: string[]) {
  const owned = worktreesRoots.map((root) => `${path.resolve(root)}${path.sep}`);
  return !projects.some((project) => owned.some((root) => path.resolve(project.root).startsWith(root)));
}

export class TaskDatabase {
  private readonly database: DatabaseSync;
  private readonly worktreesRoots: string[];
  private readonly saveTask: StatementSync;
  private readonly saveMessage: StatementSync;
  private readonly saveSubagent: StatementSync;
  private readonly saveActivity: StatementSync;
  private readonly searchMessages: StatementSync;
  private closed = false;

  constructor(file: string, options: { worktreesRoots?: string[] } = {}) {
    this.worktreesRoots = options.worktreesRoots ?? [];
    this.database = new DatabaseSync(file);
    this.database.function("js_lower", { deterministic: true }, (value) => typeof value === "string" ? value.toLowerCase() : null);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS worktrees (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (task_id, id)
      );
      CREATE INDEX IF NOT EXISTS messages_task_position ON messages(task_id, position);
      CREATE TABLE IF NOT EXISTS subagents (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (task_id, id)
      );
      CREATE INDEX IF NOT EXISTS subagents_task_position ON subagents(task_id, position);
      CREATE TABLE IF NOT EXISTS subagent_activity (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        subagent_id TEXT NOT NULL,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (task_id, subagent_id, id)
      );
      CREATE INDEX IF NOT EXISTS subagent_activity_position ON subagent_activity(task_id, subagent_id, position);
      CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    `);
    this.prepareHistoryMetadata();
    this.saveTask = this.database.prepare("INSERT INTO tasks (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data");
    this.saveMessage = this.database.prepare("INSERT INTO messages (task_id, id, position, data, message_at, audible, has_attachment) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(task_id, id) DO UPDATE SET position = excluded.position, data = excluded.data, message_at = excluded.message_at, audible = excluded.audible, has_attachment = excluded.has_attachment");
    this.saveSubagent = this.database.prepare("INSERT INTO subagents (task_id, id, position, data) VALUES (?, ?, ?, ?) ON CONFLICT(task_id, id) DO UPDATE SET position = excluded.position, data = excluded.data");
    this.saveActivity = this.database.prepare("INSERT INTO subagent_activity (task_id, subagent_id, id, position, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id, subagent_id, id) DO UPDATE SET position = excluded.position, data = excluded.data");
    this.searchMessages = this.database.prepare(`
      SELECT DISTINCT task_id FROM messages
      WHERE task_id IN (SELECT value FROM json_each(?))
        AND instr(js_lower(CASE WHEN json_valid(data) THEN json_extract(data, '$.text') END), ?) > 0
    `);
    this.liftEmbeddedSubagents();
    this.liftEmbeddedWorktrees();
    this.rejoinSetAside();
  }

  /** Counts and indexed timestamps let the thread list load without reading conversation bodies. */
  private prepareHistoryMetadata() {
    const columns = this.database.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (!columns.some((column) => column.name === "message_at")) {
        this.database.exec(`
          ALTER TABLE messages ADD COLUMN message_at REAL;
          ALTER TABLE messages ADD COLUMN audible INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE messages ADD COLUMN has_attachment INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE tasks ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE tasks ADD COLUMN attachment_count INTEGER NOT NULL DEFAULT 0;
          UPDATE messages SET
            message_at = CASE WHEN json_valid(data) THEN json_extract(data, '$.at') END,
            audible = CASE WHEN json_valid(data) THEN CASE WHEN coalesce(json_extract(data, '$.withdrawn'), json_extract(data, '$.quiet'), 0) = 1 THEN 0 ELSE 1 END ELSE 1 END,
            has_attachment = CASE WHEN json_valid(data) THEN CASE WHEN json_array_length(data, '$.attachments') > 0 THEN 1 ELSE 0 END ELSE 0 END;
          UPDATE tasks SET
            message_count = (SELECT count(*) FROM messages WHERE task_id = tasks.id),
            attachment_count = (SELECT coalesce(sum(has_attachment), 0) FROM messages WHERE task_id = tasks.id);
        `);
      }
      this.database.exec(`
        CREATE INDEX IF NOT EXISTS messages_task_audible_position ON messages(task_id, audible, position);
        CREATE TRIGGER IF NOT EXISTS messages_summary_insert AFTER INSERT ON messages BEGIN
          UPDATE tasks SET message_count = message_count + 1, attachment_count = attachment_count + NEW.has_attachment WHERE id = NEW.task_id;
        END;
        CREATE TRIGGER IF NOT EXISTS messages_summary_update AFTER UPDATE OF has_attachment ON messages BEGIN
          UPDATE tasks SET attachment_count = attachment_count + NEW.has_attachment - OLD.has_attachment WHERE id = NEW.task_id;
        END;
        CREATE TRIGGER IF NOT EXISTS messages_summary_delete AFTER DELETE ON messages BEGIN
          UPDATE tasks SET message_count = message_count - 1, attachment_count = attachment_count - OLD.has_attachment WHERE id = OLD.task_id;
        END;
      `);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Tasks written while a checkout belonged to exactly one thread carry it inside themselves. Giving
   * each checkout a row of its own is what lets a second thread claim it; the fork the thread had
   * already made stays with the thread. A checkout on a thread with no project remains on disk for
   * the manual worktree manager.
   */
  private liftEmbeddedWorktrees() {
    const stale: Array<{ id: string; task: Record<string, unknown> }> = [];
    for (const row of this.database.prepare("SELECT id, data FROM tasks").iterate() as Iterable<{ id: string; data: string }>) {
      const task = JSON.parse(row.data) as Record<string, unknown>;
      if (task.worktree) stale.push({ id: row.id, task });
    }
    if (!stale.length) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const save = this.database.prepare("UPDATE tasks SET data = ? WHERE id = ?");
      const saveWorktree = this.database.prepare("INSERT INTO worktrees (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data");
      for (const { id, task } of stale) {
        const { worktree, ...rest } = task as { worktree: Record<string, unknown> } & Record<string, unknown>;
        const { enteredAt, ...record } = worktree;
        const lifted = { ...record, projectId: rest.projectId };
        if (!isWorktree(lifted)) {
          save.run(JSON.stringify(rest), id);
          continue;
        }
        saveWorktree.run(lifted.id, JSON.stringify(lifted));
        save.run(JSON.stringify({ ...rest, worktreeId: lifted.id, ...(typeof enteredAt === "number" ? { worktreeEnteredAt: enteredAt } : {}) }), id);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Tasks written before subagents had rows of their own still carry them inside the task record. */
  private liftEmbeddedSubagents() {
    const stale: Array<{ id: string; task: { subagents?: Subagent[] } }> = [];
    for (const row of this.database.prepare("SELECT id, data FROM tasks").iterate() as Iterable<{ id: string; data: string }>) {
      const task = JSON.parse(row.data) as { subagents?: Subagent[] };
      if (task.subagents) stale.push({ id: row.id, task });
    }
    if (!stale.length) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const save = this.database.prepare("UPDATE tasks SET data = ? WHERE id = ?");
      for (const { id, task } of stale) {
        const { subagents = [], ...rest } = task;
        subagents.forEach((subagent, index) => this.writeSubagent(id, index, subagent));
        save.run(JSON.stringify(rest), id);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Home could once start fresh, which put its conversation away inside its own record. Those messages go back to rows of their own, before whatever was said since. */
  private rejoinSetAside() {
    const stale = this.database.prepare("SELECT id, data, message_count AS said FROM tasks WHERE json_valid(data) AND json_type(data, '$.home.setAside') IS NOT NULL").all() as Array<{ id: string; data: string; said: number }>;
    if (!stale.length) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const shift = this.database.prepare("UPDATE messages SET position = position + ? WHERE task_id = ?");
      for (const { id, data, said } of stale) {
        const { home, messages } = withSetAsideRejoined(JSON.parse(data) as Omit<Thread, "messages">, said > 0);
        shift.run(messages.length, id);
        messages.forEach((message, index) => this.writeMessage(id, index, message));
        this.saveTask.run(id, JSON.stringify(home));
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private writeMessage(taskId: string, index: number, message: ConversationMessage) {
    const withdrawn = message.withdrawn ?? (message as ConversationMessage & { quiet?: boolean }).quiet;
    this.saveMessage.run(taskId, message.id, index, JSON.stringify(message), message.at, withdrawn ? 0 : 1, message.attachments?.length ? 1 : 0);
  }

  private writeSubagent(taskId: string, index: number, subagent: Subagent) {
    const { activity = [], ...record } = subagent;
    this.saveSubagent.run(taskId, subagent.id, index, JSON.stringify(record));
    activity.forEach((item, position) => this.saveActivity.run(taskId, subagent.id, item.id, position, JSON.stringify(item)));
  }

  listAutomations(): Automation[] {
    const automations: Automation[] = [];
    for (const { data } of this.database.prepare("SELECT data FROM automations ORDER BY task_id").iterate() as Iterable<{ data: string }>) {
      const automation = parseAutomationRow(data);
      if (automation) automations.push(automation);
    }
    return automations;
  }

  saveAutomation(automation: Automation) {
    this.database
      .prepare("INSERT INTO automations (id, task_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, data = excluded.data")
      .run(automation.id, automation.taskId, JSON.stringify(automation));
  }

  deleteAutomation(id: string) {
    this.database.prepare("DELETE FROM automations WHERE id = ?").run(id);
  }

  /** One clean cutover: discard app records tied to the old home, never Codex's original sessions. */
  cutOverCodexThreads() {
    const marker = "privateCodexHome.v2";
    if (this.database.prepare("SELECT 1 FROM settings WHERE key = ?").get(marker)) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const old = "SELECT id FROM tasks WHERE json_valid(data) AND json_extract(data, '$.engine') = 'codex'";
      for (const table of ["automations", "messages", "subagent_activity", "subagents"]) {
        this.database.exec(`DELETE FROM ${table} WHERE task_id IN (${old})`);
      }
      this.database.exec(`DELETE FROM tasks WHERE id IN (${old})`);
      // A thread currently using Claude can still carry an older Codex continuation.
      this.database.exec("UPDATE tasks SET data = json_set(json_remove(data, '$.continuation'), '$.continuationStatus', 'none') WHERE json_valid(data) AND json_extract(data, '$.continuation.provider') = 'codex'");
      this.database.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(marker);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  load(options: { summariesOnly?: boolean } = {}): LoadedTaskStore | null {
    const taskRecords = Array.from(
      this.database.prepare("SELECT data FROM tasks").iterate() as Iterable<{ data: string }>,
      ({ data }) => JSON.parse(data) as Omit<Thread, "messages">,
    );
    const projects = Array.from(
      this.database.prepare("SELECT data FROM projects ORDER BY position").iterate() as Iterable<{ data: string }>,
      ({ data }) => JSON.parse(data) as Project,
    );
    const lastFolderRow = this.database.prepare("SELECT value FROM settings WHERE key = 'lastFolder'").get() as { value: string } | undefined;
    if (!taskRecords.length && !projects.length && !lastFolderRow) return null;

    const messages = new Map<string, ConversationMessage[]>();
    if (!options.summariesOnly) {
      for (const row of this.database.prepare("SELECT task_id, data FROM messages ORDER BY task_id, position").iterate() as Iterable<{ task_id: string; data: string }>) {
        const values = messages.get(row.task_id) ?? [];
        values.push(JSON.parse(row.data) as ConversationMessage);
        messages.set(row.task_id, values);
      }
    }
    const subagents = new Map<string, Subagent[]>();
    for (const row of this.database.prepare("SELECT task_id, id, data FROM subagents ORDER BY task_id, position").iterate() as Iterable<{ task_id: string; data: string }>) {
      const values = subagents.get(row.task_id) ?? [];
      values.push({ ...JSON.parse(row.data) as Omit<Subagent, "activity">, activity: [] });
      subagents.set(row.task_id, values);
    }
    const tasks = taskRecords
      .map((task) => ({
        ...task,
        messages: messages.get(task.id) ?? [],
        ...(subagents.has(task.id) ? { subagents: subagents.get(task.id) } : {}),
      }))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const worktrees = Array.from(
      this.database.prepare("SELECT data FROM worktrees").iterate() as Iterable<{ data: string }>,
      ({ data }) => JSON.parse(data) as Worktree,
    );
    const data: ThreadStoreData = {
      version: 2,
      tasks,
      projects,
      worktrees,
      lastFolder: lastFolderRow ? JSON.parse(lastFolderRow.value) as string | null : null,
    };
    const validated = validateThreadStoreData(data);
    if (!validated.ok) throw new Error(validated.errors.join(" "));
    const result: LoadedTaskStore = { ...validated.data, hiddenTasks: validated.hiddenTasks };
    if (options.summariesOnly) {
      const summaries = new Map<string, NonNullable<Thread["historySummary"]>>();
      const rows = this.database.prepare(`
        SELECT id, message_count, attachment_count,
          (SELECT message_at FROM messages WHERE task_id = tasks.id ORDER BY position LIMIT 1) AS first_at,
          (SELECT message_at FROM messages WHERE task_id = tasks.id AND audible = 1 ORDER BY position DESC LIMIT 1) AS last_at
        FROM tasks WHERE message_count > 0
      `).iterate() as Iterable<{ id: string; message_count: number; attachment_count: number; first_at: number | null; last_at: number | null }>;
      for (const row of rows) {
        const summary: NonNullable<Thread["historySummary"]> = { messageCount: row.message_count, attachmentCount: row.attachment_count };
        if (typeof row.first_at === "number") summary.firstMessageAt = row.first_at;
        if (typeof row.last_at === "number") summary.lastAudibleAt = row.last_at;
        summaries.set(row.id, summary);
      }
      result.unloadedTaskIds = [];
      result.tasks = result.tasks.map((task) => {
        const historySummary = summaries.get(task.id);
        if (!historySummary) return task;
        result.unloadedTaskIds!.push(task.id);
        return { ...task, historySummary };
      });
    }
    return result;
  }

  /** Every image a stored message still names, as the absolute paths the messages carry. */
  attachmentPaths(): string[] {
    return Array.from(
      this.database.prepare("SELECT DISTINCT value FROM messages, json_each(json_extract(messages.data, '$.attachments')) WHERE messages.has_attachment = 1 AND type = 'text'").iterate() as Iterable<{ value: string }>,
      ({ value }) => value,
    );
  }

  loadThreadMessages(taskId: string): ConversationMessage[] {
    if (!this.database.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId)) throw new Error("Thread no longer exists.");
    const messages = Array.from(
      this.database.prepare("SELECT data FROM messages WHERE task_id = ? ORDER BY position").iterate(taskId) as Iterable<{ data: string }>,
      ({ data }) => JSON.parse(data) as unknown,
    );
    return parseStoredConversationMessages(messages);
  }

  /** Which of these threads have a stored message whose text contains `search`, which is already lowercased. */
  searchThreadMessages(search: string, taskIds: string[]): string[] {
    return Array.from(
      this.searchMessages.iterate(JSON.stringify(taskIds), search) as Iterable<{ task_id: string }>,
      ({ task_id }) => task_id,
    );
  }

  /** A subagent's activity, read only when someone opens it: a session's logs never all fit in the window. */
  subagentActivity(taskId: string, subagentId: string): SubagentActivity[] {
    return Array.from(
      this.database.prepare("SELECT data FROM subagent_activity WHERE task_id = ? AND subagent_id = ? ORDER BY position").iterate(taskId, subagentId) as Iterable<{ data: string }>,
      ({ data }) => JSON.parse(data) as SubagentActivity,
    );
  }

  persist(delta: TaskStoreDelta) {
    /**
     * A project row and the last folder are where the user's own directories are recorded, so a
     * delta that would move either into the app's worktrees is dropped instead of written. The rest
     * of the delta still lands: losing transcripts is a worse answer than keeping the folder on disk.
     */
    const writesProjects = !delta.projects || projectRootsAreOwn(delta.projects, this.worktreesRoots);
    const writesLastFolder = delta.lastFolder === undefined
      || projectRootsAreOwn(delta.lastFolder ? [{ root: delta.lastFolder }] : [], this.worktreesRoots);
    if (!writesProjects || !writesLastFolder) {
      console.error("Refused to record a folder inside the app's worktrees directory.", { projects: delta.projects, lastFolder: delta.lastFolder });
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (delta.projects && writesProjects) {
        this.database.exec("DELETE FROM projects");
        const insertProject = this.database.prepare("INSERT INTO projects (id, position, data) VALUES (?, ?, ?)");
        delta.projects.forEach((project, index) => insertProject.run(project.id, index, JSON.stringify(project)));
      }
      if (delta.worktrees) {
        this.database.exec("DELETE FROM worktrees");
        const insertWorktree = this.database.prepare("INSERT INTO worktrees (id, data) VALUES (?, ?)");
        for (const worktree of delta.worktrees) insertWorktree.run(worktree.id, JSON.stringify(worktree));
      }
      if (delta.lastFolder !== undefined && writesLastFolder) {
        this.database.prepare("INSERT INTO settings (key, value) VALUES ('lastFolder', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(delta.lastFolder));
      }
      if (delta.removedTasks?.length) {
        const dropTask = this.database.prepare("DELETE FROM tasks WHERE id = ?");
        const dropMessages = this.database.prepare("DELETE FROM messages WHERE task_id = ?");
        const dropSubagents = this.database.prepare("DELETE FROM subagents WHERE task_id = ?");
        const dropActivity = this.database.prepare("DELETE FROM subagent_activity WHERE task_id = ?");
        for (const id of delta.removedTasks) {
          dropMessages.run(id);
          dropActivity.run(id);
          dropSubagents.run(id);
          dropTask.run(id);
        }
      }
      for (const change of delta.tasks) {
        this.saveTask.run(change.task.id, JSON.stringify(change.task));
        for (const { index, message } of change.messages) this.writeMessage(change.task.id, index, message);
        for (const { index, subagent } of change.subagents ?? []) this.saveSubagent.run(change.task.id, subagent.id, index, JSON.stringify(subagent));
        for (const { subagentId, index, item } of change.activity ?? []) this.saveActivity.run(change.task.id, subagentId, item.id, index, JSON.stringify(item));
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}
