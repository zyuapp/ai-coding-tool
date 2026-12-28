import type { AgentEngine } from "../../domain/agent-engine.js";

/** How an import ended: the threads it made, and the titles of the sessions it could not read. */
export type SessionImportResult = { brought: number; failed: string[] };

/** Bringing in the conversations held in the engines' own commands. */
export type SessionImport = {
  /** The sessions each engine has that the app does not, absent before it was looked at. `more` follows an earlier import. */
  found: { [Engine in AgentEngine]?: { count: number; more: boolean } };
  /** The import going, one at a time. */
  run: SessionImportResult & { engine: AgentEngine; done: number; total: number } | null;
  results: { [Engine in AgentEngine]?: SessionImportResult };
  errors: { [Engine in AgentEngine]?: string };
};

export type SessionImportState = {
  sessionImport: SessionImport;
  /** Every session an import has dealt with, oldest first, so one whose thread is gone is not offered again. Survives a restart. */
  importedSessions: string[];
};

export const MAX_IMPORTED_SESSIONS = 10_000;

export const NO_SESSION_IMPORT: SessionImport = { found: {}, run: null, results: {}, errors: {} };

export function initialSessionImportState(): SessionImportState {
  return { sessionImport: NO_SESSION_IMPORT, importedSessions: [] };
}
