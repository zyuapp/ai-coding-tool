/**
 * Home: the one thread that belongs to no project and runs the others for the user. It is a
 * coordinator whose threads are listed as any other, and its one conversation is read a day at a time.
 */
import type { Thread } from "./thread.js";

export const HOME_TITLE = "Home";

export type HomeState = {
  /** When a version that could start fresh last emptied the conversation. Threads that ended before it belong to what was let go. */
  since?: number;
  /** When the user last wrote to it. A Home they never wrote to tells them nothing by itself. */
  usedAt?: number;
  /** The Home on another computer the user wrote to at `usedAt`, which tells them what this computer's threads do until they write to this one again. */
  speaker?: HomeSpeaker;
  /** For each paired computer, how far its threads' news has been taken. */
  heard?: Record<string, HomeHeard>;
};

export type HomeSpeaker = { homeId: string; usedAt: number };

/** The newest turn that ended there, on that computer's clock, and what its threads were asking of the user, by id. */
export type HomeHeard = { at: number; asks: string[] };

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
