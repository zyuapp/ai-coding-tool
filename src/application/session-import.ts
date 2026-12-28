import { AGENT_ENGINES, capabilitiesFor, type AgentEngine } from "../domain/agent-engine.js";
import type { AgentDraft } from "../domain/agent-draft.js";
import { createConversationMessage, type ConversationMessage } from "../domain/conversation.js";
import type { ImportableSession } from "../domain/saved-session.js";
import { rankedThread } from "../domain/thread-storage.js";
import type { Thread } from "../domain/thread.js";
import type { SessionImport, SessionImportResult } from "./state/session-import.js";

/** One engine's row under Import. */
export type SessionImportRow = {
  engine: AgentEngine;
  name: string;
  says: string;
  /** How far the import going has got. */
  run: { done: number; total: number } | null;
  /** Everything it was asked for is in. */
  finished: boolean;
  canImport: boolean;
};

/** The engines whose own command keeps conversations the app can bring in. */
export const IMPORT_ENGINES: readonly AgentEngine[] = AGENT_ENGINES.filter((engine) => capabilitiesFor(engine).savedSessions !== null);

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function outcome({ brought, failed }: SessionImportResult) {
  if (!failed.length) return `${brought} imported`;
  return `${brought} imported. ${failed.length === 1 ? `“${failed[0]}”` : failed.length} couldn’t be read.`;
}

function status({ found, run, results, errors }: SessionImport, engine: AgentEngine) {
  const sessions = found[engine];
  const error = run?.engine === engine ? undefined : errors[engine];
  if (error) return error;
  if (sessions?.count) return sessions.more ? counted(sessions.count, "new session") : `${counted(sessions.count, "session")} on this computer`;
  const result = results[engine];
  if (result) return outcome(result);
  return sessions ? "No new sessions" : "Looking for sessions…";
}

export function sessionImportRows(state: SessionImport): SessionImportRow[] {
  return IMPORT_ENGINES.map((engine) => {
    const run = state.run?.engine === engine ? { done: state.run.done, total: state.run.total } : null;
    const waiting = Boolean(state.found[engine]?.count);
    return {
      engine,
      name: capabilitiesFor(engine).savedSessions!,
      says: status(state, engine),
      run,
      finished: !waiting && state.results[engine] !== undefined && state.errors[engine] === undefined,
      canImport: waiting && state.run === null,
    };
  });
}

/**
 * A saved session as a thread, read and settled. Its first message here forks the session, so the
 * original stays as it was. Its project and its place in the list are the reducer's to give.
 */
export function importedThread(session: ImportableSession, agent: AgentDraft, said: readonly ConversationMessage[]): Thread {
  const last = said.at(-1)?.at || session.updatedAt;
  const notice = { ...createConversationMessage("system", `Imported from ${capabilitiesFor(agent.engine).savedSessions}. The original won’t change.`), at: last };
  return rankedThread({
    id: crypto.randomUUID(),
    title: session.title,
    executionPolicy: agent.policy,
    engine: agent.engine,
    model: agent.model,
    effort: agent.effort,
    ...(capabilitiesFor(agent.engine).fastMode ? { fastMode: agent.fastMode } : {}),
    messages: [...said, notice],
    continuation: { provider: agent.engine, value: session.id },
    continuationStatus: "available",
    inheritedContinuation: true,
    lastChangeSnapshot: { files: [], capturedAt: last },
    createdAt: said[0]?.at || session.createdAt,
    updatedAt: last,
  });
}

/** The same thread with its conversation left in the store, to be read when it is opened. */
export function unloadedThread(thread: Thread): Thread {
  const { messages } = thread;
  return {
    ...thread,
    messages: [],
    historySummary: { messageCount: messages.length, attachmentCount: 0, ...(messages.length ? { firstMessageAt: messages[0]!.at, lastAudibleAt: messages.at(-1)!.at } : {}) },
  };
}
