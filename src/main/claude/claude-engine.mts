import type { EngineModule } from "../agent/engine-module.mjs";
import { claudeBinary } from "./claude-binary.mjs";

export const claudeEngine: EngineModule = {
  binary: claudeBinary,
  services: {
    commands: async ({ workspaceRoot, projectless }) => (await import("./claude-agent-provider.mjs")).discoverClaudeCommands(workspaceRoot, projectless),
    suggestTitle: async (text, images) => (await import("./claude-title-writer.mjs")).suggestTaskTitle(text, images),
    planUsage: async () => (await import("./claude-plan-usage.mjs")).readPlanUsage(),
    readiness: async () => (await import("./claude-readiness.mjs")).readClaudeReadiness(),
    update: async () => (await import("../agent/engine-binary.mjs")).upgradeEngine(claudeBinary),
    subagentMetadata: async (id, sessionId) => (await import("./claude-subagent-metadata.mjs")).readClaudeSubagentMetadata(id, sessionId),
    savedSessions: async () => (await import("./claude-saved-sessions.mjs")).readClaudeSavedSessions(),
    savedConversation: async (id) => (await import("./claude-saved-sessions.mjs")).readClaudeSavedConversation(id),
    deleteSessions: async (ids) => {
      const { deleteSession } = await import("@anthropic-ai/claude-agent-sdk");
      await Promise.allSettled(ids.map((id) => deleteSession(id)));
    },
    projectMoved: async (from, to) => (await import("./claude-project-memory.mjs")).carryClaudeMemory(from, to),
  },
  createProvider: async ({ pool }) => new (await import("./claude-agent-provider.mjs")).ClaudeAgentProvider({ pool }),
};
