import { AGENT_ENGINES, capabilitiesFor, engineLabel, policyFor, type AgentEngine, type AgentModel } from "./agent-engine.js";
import { createConversationMessage, type ConversationMessage } from "./conversation.js";
import type { AgentEffort, Continuation } from "./run.js";
import type { Thread } from "./thread.js";
import type { ContextUsage } from "./thread-run.js";

/** A session the thread keeps on an engine it no longer runs on, resumed if the thread comes back to it. */
export type ParkedSession = {
  continuation: Continuation;
  /** The newest message the session has seen. Absent when it has seen none of the thread's messages. */
  seenThrough?: string;
  /** Forked rather than resumed when the thread comes back, as a session the thread copied or moved is. */
  inherited?: true;
  contextUsage?: ContextUsage;
};

export type ParkedSessions = Partial<Record<AgentEngine, ParkedSession>>;

/** Messages the engine the thread runs on has not seen: every one after `after`, or all of them without it. */
export type Handoff = { after?: string };

/** What a thread runs on once it changes engine. */
export type EngineChoice = { engine: AgentEngine; model: AgentModel; effort: AgentEffort };

/**
 * The thread on another engine. Its session on the engine it leaves is parked with how far that session
 * read, a session parked on the engine it reaches is taken back up, and whatever that engine has not
 * seen waits as a handoff for the next prompt.
 */
export function switchedEngine(thread: Thread, choice: EngineChoice, at: number): Thread {
  const { continuation, inheritedContinuation, contextUsage, handoff, parkedSessions, fastMode, ...rest } = thread;
  const parked: ParkedSessions = { ...parkedSessions };
  if (continuation) {
    const seenThrough = handoff ? handoff.after : [...thread.messages].reverse().find(heard)?.id;
    parked[thread.engine] = { continuation, ...(seenThrough ? { seenThrough } : {}), ...(inheritedContinuation ? { inherited: true as const } : {}), ...(contextUsage ? { contextUsage } : {}) };
  }
  const back = parked[choice.engine];
  delete parked[choice.engine];
  const after = back?.seenThrough;
  const owed = unseenMessages(thread.messages, after).some(heard);
  return {
    ...rest,
    engine: choice.engine,
    model: choice.model,
    effort: choice.effort,
    executionPolicy: policyFor(choice.engine, thread.executionPolicy),
    ...(capabilitiesFor(choice.engine).fastMode ? { fastMode: fastMode ?? false } : {}),
    ...(back ? { continuation: back.continuation, continuationStatus: "available" as const } : { continuationStatus: "none" as const }),
    ...(back?.inherited ? { inheritedContinuation: true as const } : {}),
    ...(back?.contextUsage ? { contextUsage: back.contextUsage } : {}),
    ...(Object.keys(parked).length ? { parkedSessions: parked } : {}),
    ...(owed ? { handoff: after ? { after } : {} } : {}),
    messages: withSwitchNotice(thread.messages, thread.engine, choice.engine, at),
    updatedAt: at,
  };
}

/** Every session the thread holds, its own and its parked ones, forked on next use rather than resumed. */
export function withSessionsForked<T extends Pick<Thread, "continuation" | "inheritedContinuation" | "parkedSessions">>(thread: T): T {
  const forked = thread.continuation ? { ...thread, inheritedContinuation: true as const } : thread;
  if (!thread.parkedSessions) return forked;
  const parkedSessions = Object.fromEntries(Object.entries(thread.parkedSessions).map(([engine, session]) => [engine, { ...session, inherited: true as const }])) as ParkedSessions;
  return { ...forked, parkedSessions };
}

function switchText(from: AgentEngine, to: AgentEngine) {
  return `Switched from ${engineLabel(from)} to ${engineLabel(to)}`;
}

/**
 * The thread's messages with a notice of the switch. A notice nothing has followed yet is replaced,
 * and one that a switch back undoes goes away.
 */
function withSwitchNotice(messages: ConversationMessage[], from: AgentEngine, to: AgentEngine, at: number): ConversationMessage[] {
  const last = messages.at(-1);
  const origin = last?.kind === "system" && !last.tone ? AGENT_ENGINES.find((engine) => last.text === switchText(engine, from)) : undefined;
  const kept = origin ? messages.slice(0, -1) : messages;
  const start = origin ?? from;
  if (start === to) return kept;
  return [...kept, { ...createConversationMessage("system", switchText(start, to)), at }];
}

function unseenMessages(messages: readonly ConversationMessage[], after: string | undefined): readonly ConversationMessage[] {
  if (after === undefined) return messages;
  const index = messages.findIndex((message) => message.id === after);
  return index < 0 ? messages : messages.slice(index + 1);
}

/** What an agent needs to hear of a message: what was said, what was done, and what failed. App notices are left out. */
function heard(message: ConversationMessage) {
  if (message.withdrawn) return false;
  return message.kind !== "system" || message.tone === "error";
}

const MESSAGE_LIMIT = 6_000;
const TOOL_LIMIT = 300;
const TRANSCRIPT_LIMIT = 150_000;

function clipped(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit)}… [cut]` : text;
}

function userLines(message: ConversationMessage): string[] {
  return [
    `[User] ${clipped(message.text, MESSAGE_LIMIT)}`,
    ...(message.annotations ?? []).map((note) => `  On "${clipped(note.quote, 400)}": ${note.note}`),
    ...(message.pastes ?? []).map((paste) => `  Pasted: ${clipped(paste.text, MESSAGE_LIMIT)}`),
    ...(message.files ?? []).map((file) => `  Attached ${file.folder ? "folder" : "file"}: ${file.path}`),
    ...(message.attachments ?? []).map((path) => `  Attached image: ${path}`),
  ];
}

function entry(message: ConversationMessage): string {
  if (message.kind === "user") return userLines(message).join("\n");
  if (message.kind === "assistant") return `[Agent] ${clipped(message.text, MESSAGE_LIMIT)}`;
  if (message.kind === "tool") return `[Agent used ${message.text}] ${clipped((message.detail ?? "").replace(/\s+/g, " ").trim(), TOOL_LIMIT)}`;
  return `[Error] ${clipped([message.text, message.detail].filter(Boolean).join(": "), MESSAGE_LIMIT)}`;
}

/**
 * The prompt with the conversation its engine has missed in front of it, newest kept first where all of
 * it would not fit. `history` holds the thread's messages from before this turn.
 */
export function handoffPrompt(history: readonly ConversationMessage[], handoff: Handoff | undefined, prompt: string): string {
  if (!handoff) return prompt;
  const entries = unseenMessages(history, handoff.after).filter(heard).map(entry);
  if (!entries.length) return prompt;
  let size = 0;
  let first = entries.length;
  while (first > 0 && size + entries[first - 1]!.length <= TRANSCRIPT_LIMIT) size += entries[--first]!.length + 2;
  const kept = entries.slice(first);
  const dropped = first ? [`[${first} earlier ${first === 1 ? "entry" : "entries"} left out]`] : [];
  const lead = handoff.after
    ? "Since your last turn in this thread, another agent worked in it. This is what happened while you were away, oldest first."
    : "This thread started with another agent. This is the conversation so far, oldest first.";
  return `<thread-handoff>\n${lead} Any file changes it describes are already in the working tree. Take it as context; the request follows the closing tag.\n\n${[...dropped, ...kept].join("\n\n")}\n</thread-handoff>\n\n${prompt}`;
}
