/** Bringing the conversations held in an engine's own command in as threads. */
import { normalizeDraft, type AgentDraft } from "../../domain/agent-draft.js";
import { defaultEffortFor, type AgentEngine } from "../../domain/agent-engine.js";
import type { SavedSessionFolder } from "../../domain/saved-session.js";
import type { Thread } from "../../domain/thread.js";
import type { WorkspaceRecord } from "../../domain/workspace.js";
import { broughtIn, projectsOf } from "../project-commands.js";
import { IMPORT_ENGINES } from "../session-import.js";
import { catalogOf } from "../state/engines.js";
import { draftOf } from "../state/new-thread-draft.js";
import { MAX_IMPORTED_SESSIONS, NO_SESSION_IMPORT, type SessionImport, type SessionImportState } from "../state/session-import.js";
import { lastSortIndex } from "../thread-order.js";
import type { WorkspaceState } from "../workspace-state.js";
import type { SliceTransition } from "./slice.js";
import { addedIn, threadsOf } from "./thread-edits.js";
import type { WorkspaceInput } from "./types.js";

export const SESSION_IMPORT_INPUTS = ["session-import.read", "session-import.found", "session-import.run", "session-import.brought", "session-import.done", "session-import.failed"] as const;
type SessionImportInput = Extract<WorkspaceInput, { type: (typeof SESSION_IMPORT_INPUTS)[number] }>;

/** A session made a thread, with the folder its project is and that folder opened, unless it is gone. */
export type BroughtSession = { thread: Thread; folder?: SavedSessionFolder; workspace?: WorkspaceRecord };

export type SessionImportEvent =
  | { type: "session-import.found"; engine: AgentEngine; count: number }
  /** Some of an import's sessions dealt with: `done` of `total` so far. `handled` names each of them, `failed` titles those that could not be read. */
  | { type: "session-import.brought"; engine: AgentEngine; done: number; total: number; handled: string[]; sessions: BroughtSession[]; failed: string[] }
  | { type: "session-import.done"; engine: AgentEngine }
  | { type: "session-import.failed"; engine: AgentEngine; message: string };

export type SessionImportEffect =
  /** `known` is every session the app already has. */
  | { type: "session-import.list"; engine: AgentEngine; known: string[] }
  | { type: "session-import.import"; engine: AgentEngine; known: string[]; agent: AgentDraft };

/** The sessions the app has: every one an import dealt with, and every one a thread is held in. */
function knownSessions(state: WorkspaceState): string[] {
  const held = state.threads.flatMap((thread) => [thread.continuation?.value, ...Object.values(thread.parkedSessions ?? {}).map((parked) => parked?.continuation?.value)]);
  return [...new Set([...state.importedSessions, ...held.filter((id): id is string => id !== undefined)])];
}

/** What a new thread on the engine would run on. */
function agentFor(state: WorkspaceState, engine: AgentEngine): AgentDraft {
  const draft = draftOf(state);
  return draft.engine === engine ? draft : normalizeDraft(catalogOf(state), { engine, effort: defaultEffortFor(engine), policy: draft.policy, fastMode: false });
}

export function reduceSessionImport(state: WorkspaceState, input: SessionImportInput): SliceTransition<SessionImportState> {
  const current = state.sessionImport;
  const patch = (change: Partial<SessionImport>) => ({ sessionImport: { ...current, ...change } });
  switch (input.type) {
    case "session-import.read": {
      const known = knownSessions(state);
      return {
        patch: patch({ results: NO_SESSION_IMPORT.results, errors: NO_SESSION_IMPORT.errors }),
        effects: IMPORT_ENGINES.map((engine) => ({ type: "session-import.list", engine, known })),
      };
    }

    case "session-import.found":
      /** A count taken while an import goes is out of date before it is drawn. */
      if (current.run?.engine === input.engine) return {};
      return { patch: patch({ found: { ...current.found, [input.engine]: { count: input.count, more: state.importedSessions.length > 0 } } }) };

    case "session-import.run": {
      const { engine } = input;
      const found = current.found[engine];
      if (current.run || !found?.count) return {};
      if (!state.writable) return { refusal: "Nothing can be imported while saved threads can’t be written." };
      return {
        patch: patch({ run: { engine, done: 0, total: found.count, brought: 0, failed: [] }, results: { ...current.results, [engine]: undefined }, errors: { ...current.errors, [engine]: undefined } }),
        effects: [{ type: "session-import.import", engine, known: knownSessions(state), agent: agentFor(state, engine) }],
      };
    }

    case "session-import.brought": {
      const { run } = current;
      let projects = projectsOf(state);
      let threads = threadsOf(state);
      let sortIndex = lastSortIndex(state.threads);
      for (const { thread, folder, workspace } of input.sessions) {
        sortIndex += 1;
        const opened = folder && broughtIn(projects, folder, workspace);
        if (opened) projects = opened.projects;
        threads = addedIn(threads, { ...thread, sortIndex, ...(opened ? { projectId: opened.id } : {}) });
      }
      return {
        patch: {
          ...(run?.engine === input.engine ? patch({ run: { ...run, done: input.done, total: input.total, brought: run.brought + input.sessions.length, failed: [...run.failed, ...input.failed] } }) : {}),
          importedSessions: [...state.importedSessions, ...input.handled].slice(-MAX_IMPORTED_SESSIONS),
        },
        ...(input.sessions.length ? { edits: [projects, threads] } : {}),
      };
    }

    case "session-import.done": {
      const { run } = current;
      if (run?.engine !== input.engine) return {};
      const { brought, failed } = run;
      return {
        patch: patch({ run: null, found: { ...current.found, [input.engine]: { count: 0, more: true } }, ...(brought || failed.length ? { results: { ...current.results, [input.engine]: { brought, failed } } } : {}) }),
        persists: true,
      };
    }

    case "session-import.failed":
      return {
        patch: patch({ run: current.run?.engine === input.engine ? null : current.run, errors: { ...current.errors, [input.engine]: input.message } }),
        /** What did come in before it stopped is no longer waiting. */
        ...(current.run?.engine === input.engine ? { persists: true as const, effects: [{ type: "session-import.list" as const, engine: input.engine, known: knownSessions(state) }] } : {}),
      };
  }
}
