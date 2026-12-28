import { isAgentEngine, type AgentEngine } from "../domain/agent-engine.js";
import type { Declarations } from "./command-declaration.js";

/**
 * Brings the conversations held in an engine's own command in as threads. Only the user imports, so
 * neither appears in `ExternalCommand`.
 */
export type SessionImportCommand =
  /** Counts what the app does not have yet, and puts away what the last import said. */
  | { type: "session-import.read" }
  | { type: "session-import.run"; engine: AgentEngine };

export const sessionImportCommands = {
  "session-import.read": { fields: {}, at: "local" },
  "session-import.run": { fields: { engine: isAgentEngine }, at: "local" },
} satisfies Declarations<SessionImportCommand>;
