import { useEffect, useState } from "react";
import type { AvailableCommand } from "../contracts/ipc";
import type { AgentEngine } from "../domain/agent-engine";

/**
 * The commands an engine offers in a checkout, read as the checkout or engine changes and again
 * whenever the window comes back. Without a checkout they are read for the projectless one.
 */
export function useAgentCommands(workspaceId: string | undefined, engine: AgentEngine) {
  const [commands, setCommands] = useState<AvailableCommand[]>([]);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const id = workspaceId ?? (await window.desktop.projectlessWorkspace()).id;
        const result = await window.desktop.commands(id, engine);
        if (!cancelled) setCommands(result.status === "available" ? result.commands : []);
      } catch {
        if (!cancelled) setCommands([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [workspaceId, engine, token]);

  useEffect(() => {
    const reload = () => setToken((current) => current + 1);
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);

  return { commands, loading };
}

/** The skills each engine offers outside any project, read once per set of engines. Null until every engine has answered. */
export function useEngineSkills(engines: readonly AgentEngine[]) {
  const [skills, setSkills] = useState<ReadonlyMap<AgentEngine, AvailableCommand[]> | null>(null);
  const key = engines.join(" ");

  useEffect(() => {
    let cancelled = false;
    setSkills(null);
    void (async () => {
      const id = await window.desktop.projectlessWorkspace().then((workspace) => workspace.id, () => null);
      const lists = await Promise.all(key.split(" ").filter(Boolean).map(async (engine) => {
        const result = id === null ? null : await window.desktop.commands(id, engine as AgentEngine).catch(() => null);
        return [engine as AgentEngine, result?.status === "available" ? result.commands.filter((command) => command.skill) : []] as const;
      }));
      if (!cancelled) setSkills(new Map(lists));
    })();
    return () => { cancelled = true; };
  }, [key]);

  return skills;
}
