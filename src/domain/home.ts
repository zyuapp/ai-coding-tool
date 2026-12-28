/**
 * Home: the one thread that belongs to no project and runs the others for the user. It is a
 * coordinator whose threads are listed as any other, and its one conversation is read a day at a time.
 */
import type { Thread } from "./thread.js";

export const HOME_TITLE = "Home";

export type HomeState = {
  /** When a version that could start fresh last emptied the conversation. Threads that ended before it belong to what was let go. */
  since?: number;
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
