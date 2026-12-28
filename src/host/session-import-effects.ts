import { errorMessage } from "../contracts/errors.js";
import { importedThread, unloadedThread } from "../application/session-import.js";
import type { BroughtSession } from "../application/workspace-reducer/session-import.js";
import { newSessions, type ImportableSession } from "../domain/saved-session.js";
import type { WorkspaceRecord } from "../domain/workspace.js";
import type { EffectHandlers } from "./effect-host.js";
import type { HostModule } from "./host-module.js";

/** How often the window hears how far an import has got. */
const REPORT_MS = 250;

/** The conversations held in the engines' own commands, counted and brought in. */
export const sessionImportHost = {
  effects: {
    "session-import.list": async ({ engine, known }, { dispatch, desktop }) => {
      try {
        await dispatch({ type: "session-import.found", engine, count: newSessions(await desktop.savedSessions(engine), known).length });
      } catch (error) {
        await dispatch({ type: "session-import.failed", engine, message: errorMessage(error) });
      }
    },

    /**
     * One session at a time, newest first. Each conversation goes straight to the store and is read
     * back when its thread is opened, so a long history is never held in memory whole.
     */
    "session-import.import": async ({ engine, known, agent }, { dispatch, desktop }) => {
      const workspaces = new Map<string, Promise<WorkspaceRecord | undefined>>();
      const opened = (root: string) => {
        if (!workspaces.has(root)) workspaces.set(root, desktop.registerProject(root).catch(() => undefined));
        return workspaces.get(root)!;
      };
      let sessions: ImportableSession[] = [];
      let done = 0;
      let reported = Date.now();
      let batch: { handled: string[]; sessions: BroughtSession[]; failed: string[] } = { handled: [], sessions: [], failed: [] };
      const report = async () => {
        if (!batch.handled.length) return;
        const heard = batch;
        batch = { handled: [], sessions: [], failed: [] };
        reported = Date.now();
        await dispatch({ type: "session-import.brought", engine, done, total: sessions.length, ...heard });
      };
      try {
        sessions = newSessions(await desktop.savedSessions(engine), known);
        for (const session of sessions) {
          const said = await desktop.savedConversation(engine, session.id).catch(() => null);
          if (said) {
            const thread = importedThread(session, agent, said);
            const { messages, ...task } = thread;
            await desktop.persistTaskStore({ tasks: [{ task, messages: messages.map((message, index) => ({ index, message })) }] });
            const { folder } = session;
            const workspace = folder && !folder.missing ? await opened(folder.root) : undefined;
            batch.sessions.push({ thread: unloadedThread(thread), ...(folder ? { folder } : {}), ...(workspace ? { workspace } : {}) });
          } else {
            batch.failed.push(session.title);
          }
          batch.handled.push(session.id);
          done += 1;
          if (Date.now() - reported >= REPORT_MS) await report();
        }
        await report();
        await dispatch({ type: "session-import.done", engine });
      } catch (error) {
        await report();
        await dispatch({ type: "session-import.failed", engine, message: errorMessage(error) });
      }
    },
  } satisfies Partial<EffectHandlers>,
} satisfies HostModule;
