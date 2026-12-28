import { createReadStream } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { createConversationMessage, createFailureMessage, type ConversationMessage } from "../../domain/conversation.js";
import type { SavedSession } from "../../domain/saved-session.js";
import { clampTitle } from "../../domain/thread.js";
import { CLAUDE_ENTRYPOINT } from "./claude-entrypoint.mjs";
import { toolDisplayName } from "./claude-session.mjs";

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
/** How many transcripts are open at once while the list is read. */
const READERS = 16;

const configDirectory = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

/** Every transcript under the config directory, by the session it holds. */
async function transcripts(configDir: string): Promise<Map<string, string>> {
  const root = join(configDir, "projects");
  const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory());
  const files = new Map<string, string>();
  await Promise.all(folders.map(async ({ name }) => {
    for (const file of await readdir(join(root, name)).catch(() => [])) {
      if (file.endsWith(".jsonl")) files.set(file.slice(0, -".jsonl".length), join(root, name, file));
    }
  }));
  return files;
}

/**
 * Whether this app ran the session, or took it over: every row names the program that wrote it. A
 * session begun elsewhere and carried on here says so only at its end, so both ends are read.
 */
async function ranHere(path: string): Promise<boolean> {
  const mark = `"entrypoint":"${CLAUDE_ENTRYPOINT}"`;
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const part = async (start: number, length: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, start);
      return buffer.subarray(0, bytesRead).includes(mark);
    };
    if (await part(0, Math.min(size, HEAD_BYTES))) return true;
    const start = Math.max(HEAD_BYTES, size - TAIL_BYTES);
    return start < size && await part(start, size - start);
  } finally {
    await file.close();
  }
}

/** The sessions held in Claude Code itself: none a program ran, and none that are this app's own threads. */
export async function readClaudeSavedSessions(): Promise<SavedSession[]> {
  const [listed, files] = await Promise.all([listSessions({ includeProgrammatic: false }), transcripts(configDirectory())]);
  const candidates = listed.filter((session) => !session.archived && session.firstPrompt && session.cwd && files.has(session.sessionId));
  const sessions: SavedSession[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: READERS }, async () => {
    while (next < candidates.length) {
      const session = candidates[next++]!;
      if (await ranHere(files.get(session.sessionId)!).catch(() => false)) continue;
      sessions.push({
        id: session.sessionId,
        title: clampTitle((session.customTitle ?? session.summary).replace(/\s+/g, " ")) || "New thread",
        createdAt: session.createdAt ?? session.lastModified,
        updatedAt: session.lastModified,
        cwd: session.cwd!,
      });
    }
  }));
  return sessions;
}

type Row = Record<string, any>;

/** One row of a transcript, kept as what it says in a thread and where it hangs. */
type Entry = { uuid: string; parent: string | undefined; before: string | undefined; reply?: string; messages: ConversationMessage[] };

/**
 * What a saved session said, as a thread's messages. A transcript is a tree: an edited prompt leaves
 * its old branch behind, and compaction starts a new root that names the row it follows. Only the
 * branch the session ended on is told, all the way back to its first message.
 */
export async function readClaudeSavedConversation(id: string): Promise<ConversationMessage[]> {
  const path = (await transcripts(configDirectory())).get(id);
  if (!path) throw new Error("That session is no longer there.");
  return conversationOf(rowsOf(path));
}

/** The rows that belong to the conversation's tree, one at a time, so a long transcript is never held whole. */
async function* rowsOf(path: string): AsyncGenerator<Row> {
  let held: Buffer[] = [];
  const row = (line: Buffer): Row | null => {
    if (!line.includes('"parentUuid"')) return null;
    /** A live writer can leave the last line incomplete. */
    try { return JSON.parse(line.toString("utf8")) as Row; } catch { return null; }
  };
  for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const line = row(Buffer.concat([...held, chunk.subarray(start, end)]));
      held = [];
      start = end + 1;
      if (line) yield line;
    }
    held.push(chunk.subarray(start));
  }
  const last = row(Buffer.concat(held));
  if (last) yield last;
}

export async function conversationOf(rows: AsyncIterable<Row> | Iterable<Row>): Promise<ConversationMessage[]> {
  const entries = new Map<string, Entry>();
  let leaf: string | undefined;
  let before: string | undefined;
  for await (const row of rows) {
    if (typeof row.uuid !== "string" || row.isSidechain) continue;
    const reply = row.type === "assistant" && typeof row.message?.id === "string" ? row.message.id as string : undefined;
    entries.set(row.uuid, { uuid: row.uuid, parent: row.parentUuid ?? row.logicalParentUuid ?? undefined, before, messages: messagesOf(row), ...(reply ? { reply } : {}) });
    before = row.uuid;
    if (row.type === "user" || row.type === "assistant") leaf = row.uuid;
  }
  const told = new Set<string>();
  const replies = new Set<string>();
  for (let entry = leaf === undefined ? undefined : entries.get(leaf); entry && !told.has(entry.uuid);) {
    told.add(entry.uuid);
    if (entry.reply) replies.add(entry.reply);
    if (entry.parent === undefined) break;
    /** A parent the file never held still leaves what was written before it. */
    entry = entries.get(entry.parent) ?? (entry.before === undefined ? undefined : entries.get(entry.before));
  }
  /** Tools called side by side hang off one reply as branches of their own, and each was part of it. */
  const messages = [...entries.values()].flatMap((entry) => told.has(entry.uuid) || (entry.reply && replies.has(entry.reply)) ? entry.messages : []);
  return withAnswers(messages);
}

/** The last thing said before each prompt is that turn's answer, which stays open when its work folds away. */
function withAnswers(messages: ConversationMessage[]): ConversationMessage[] {
  let answered = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.kind === "user") answered = false;
    else if (message.kind === "assistant" && !answered) {
      message.answer = true;
      answered = true;
    }
  }
  return messages;
}

function messagesOf(row: Row): ConversationMessage[] {
  const parsed = Date.parse(row.timestamp);
  const at = Number.isFinite(parsed) ? parsed : 0;
  return said(row).map((message) => ({ ...message, at }));
}

function said(row: Row): ConversationMessage[] {
  if (row.type === "system") return row.subtype === "compact_boundary" ? [createConversationMessage("system", "Context compacted.")] : [];
  if (row.type === "assistant") return replied(row);
  /** A prompt typed while the agent worked reached it as an attachment to what it was doing. */
  const queued = row.type === "attachment" && row.attachment?.type === "queued_command" ? row.attachment : undefined;
  if (queued) return queued.commandMode === "prompt" && !queued.origin && !queued.isMeta ? prompted(queued.prompt) : [];
  if (row.type !== "user" || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return [];
  return prompted(row.message?.content);
}

/** Text Claude Code writes into the user's turn on its own account. */
const NOT_TYPED = /^<(?:command-name|local-command-[a-z]+|task-notification|bash-stdout|bash-stderr)>|^\[Request interrupted by user/;
const ADDED = /<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>/g;

const tagged = (text: string, tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1]?.trim() ?? "";

function prompted(content: unknown): ConversationMessage[] {
  const blocks: Row[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const typed = blocks.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [typedText(block.text)] : []).filter(Boolean).join("\n\n");
  if (typed) return [createConversationMessage("user", typed)];
  return blocks.some((block) => block?.type === "image") ? [createConversationMessage("user", "[Image]")] : [];
}

function typedText(text: string): string {
  const own = text.replace(ADDED, "").trim();
  if (own.startsWith("<command-message>")) return `${tagged(own, "command-name")} ${tagged(own, "command-args")}`.trim();
  if (own.startsWith("<bash-input>")) return `! ${tagged(own, "bash-input")}`;
  return NOT_TYPED.test(own) ? "" : own;
}

function replied(row: Row): ConversationMessage[] {
  const blocks: Row[] = Array.isArray(row.message?.content) ? row.message.content : [];
  /** Claude Code writes under this name what no model said. Only a failure among it is worth telling. */
  const synthetic = row.message?.model === "<synthetic>";
  return blocks.flatMap((block) => {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      if (row.isApiErrorMessage) return [createFailureMessage(block.text)];
      return synthetic ? [] : [createConversationMessage("assistant", block.text)];
    }
    if (block?.type === "tool_use" && typeof block.name === "string") return [createConversationMessage("tool", toolDisplayName(block.name, block.input), JSON.stringify(block.input, null, 2))];
    return [];
  });
}
