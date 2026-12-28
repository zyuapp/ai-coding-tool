/**
 * Home: the one thread that belongs to no project and runs the others for the user. It is a
 * coordinator whose threads are listed as any other, and it can start over without losing them.
 */
import type { AgentEngine, AgentModel } from "./agent-engine.js";
import type { ConversationMessage } from "./conversation.js";
import { withMemoryUnheard, type Decision } from "./coordination.js";
import type { AgentEffort, ExecutionPolicy } from "./run.js";
import type { RunThread } from "./thread-run.js";
import type { Thread } from "./thread.js";

export const HOME_TITLE = "Home";

/** The conversation Start fresh put away: its messages, and the session that holds its context. */
export type SetAsideConversation = Pick<RunThread, "continuation" | "continuationStatus" | "contextUsage" | "parkedSessions" | "handoff" | "inheritedContinuation"> & {
  messages: ConversationMessage[];
  engine: AgentEngine;
  model?: AgentModel;
  effort?: AgentEffort;
  executionPolicy: ExecutionPolicy;
  fastMode?: boolean;
  decisions?: Decision[];
  /** The memory revision its session last read, since the next conversation's session reads for itself. */
  heard?: number;
  /** When the conversation put away began, if it followed another. */
  since?: number;
};

export type HomeState = {
  /** When the conversation last started fresh. Threads that ended before it belong to the one before. */
  since?: number;
  /** What Undo brings back, until the user's next message. */
  setAside?: SetAsideConversation;
};

export type HomeThread = { home?: HomeState };

export function isHome(thread: Pick<Thread, "home"> | undefined): boolean {
  return thread?.home !== undefined;
}

/** A Home for a workspace that has none, running as the user's new threads do. */
export function homeThread(id: string, runs: Pick<Thread, "engine" | "model" | "effort" | "executionPolicy" | "fastMode">, at: number): Thread {
  return {
    id,
    title: HOME_TITLE,
    titleByUser: true,
    role: "coordinator",
    home: {},
    /** A phone lists a pinned thread first, however long ago it last spoke. */
    pinnedAt: at,
    ...runs,
    messages: [],
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: at },
    createdAt: at,
    rankedAt: at,
    updatedAt: at,
  };
}

/**
 * Home with an empty conversation and no session, the old one set aside. Starting fresh again before
 * the user has written puts both away together, so Undo still reaches the conversation they had.
 */
export function startedFresh(home: Thread, at: number): Thread {
  const whole = home.home?.setAside ? undone(home, at) : home;
  const {
    messages, continuation, continuationStatus, contextUsage, parkedSessions, handoff, inheritedContinuation, decisions,
    outcome: _outcome, outcomeUnread: _unread, runEndedAs: _ended, runOpen: _open, limitPause: _pause, report: _report, resourceStop: _stop,
    ...rest
  } = withMemoryUnheard(whole);
  const since = whole.home?.since;
  const heard = whole.memory?.heard;
  return {
    ...rest,
    messages: [],
    continuationStatus: "none",
    home: {
      since: at,
      setAside: {
        messages,
        continuationStatus,
        engine: whole.engine,
        executionPolicy: whole.executionPolicy,
        ...(whole.model ? { model: whole.model } : {}),
        ...(whole.effort ? { effort: whole.effort } : {}),
        ...(whole.fastMode === undefined ? {} : { fastMode: whole.fastMode }),
        ...(continuation ? { continuation } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        ...(parkedSessions ? { parkedSessions } : {}),
        ...(handoff ? { handoff } : {}),
        ...(inheritedContinuation ? { inheritedContinuation } : {}),
        ...(decisions?.length ? { decisions } : {}),
        ...(heard === undefined ? {} : { heard }),
        ...(since === undefined ? {} : { since }),
      },
    },
    updatedAt: at,
  };
}

/** Home with the conversation Start fresh put away, and whatever its threads have reported since after it. */
export function undone(home: Thread, at: number): Thread {
  const setAside = home.home?.setAside;
  if (!setAside) return home;
  const {
    continuation: _continuation, contextUsage: _usage, parkedSessions: _parked, handoff: _handoff, inheritedContinuation: _inherited,
    model: _model, effort: _effort, fastMode: _fast, decisions: raised, ...rest
  } = withMemoryUnheard(home);
  const { since, heard, messages, decisions, handoff, ...session } = setAside;
  const last = messages.at(-1)?.id;
  /** The session brought back never read what came in since, so its next prompt carries it. */
  const owed = handoff ?? (home.messages.length ? last === undefined ? {} : { after: last } : undefined);
  const kept = [...decisions ?? [], ...raised ?? []];
  return {
    ...rest,
    ...session,
    messages: [...messages, ...home.messages],
    ...(owed ? { handoff: owed } : {}),
    ...(kept.length ? { decisions: kept } : {}),
    ...(rest.memory && heard !== undefined ? { memory: { ...rest.memory, heard } } : {}),
    home: since === undefined ? {} : { since },
    updatedAt: at,
  };
}

/** The user has written again, so what Start fresh put away is gone. */
export function withoutSetAside(thread: Thread): Thread {
  if (!thread.home?.setAside) return thread;
  const { setAside: _gone, ...home } = thread.home;
  return { ...thread, home };
}
