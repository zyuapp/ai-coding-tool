import type { DesktopEvents } from "./desktop-events.js";
import type { WorkspaceServiceOptions } from "./workspace/workspace-service.mjs" with { "resolution-mode": "import" };

/** What a host does as its projects' folders move: each engine carries over what it keeps by path, then the runtime hears. */
export function projectFolderHooks(events: DesktopEvents): Pick<WorkspaceServiceOptions, "onProjectMoved" | "onProjectFolder"> {
  return {
    onProjectMoved: async (from, to) => {
      const { engineServices } = await import("./engines.mjs");
      await Promise.all(Object.values(engineServices).map((engine) => engine.projectMoved?.(from, to).catch((error) => console.error("Could not carry an engine's memory of a moved project:", error))));
    },
    onProjectFolder: (folder) => events.emit("workspace:project-folder", folder),
  };
}
