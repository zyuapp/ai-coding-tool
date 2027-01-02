import { backfillProjectSortIndex } from "./project-order.js";
import { backfillSortIndex } from "./thread-order.js";
import { restoredThreads, withCutOffTurnsEnded } from "./thread-restore.js";
import { resumedAfterUpdate } from "./update-relaunch.js";
import { discardedLeads } from "./workspace-reducer/coordination-remote.js";
import { subagentSessionsDropped } from "./workspace-reducer/subagents.js";
import { projectFolderCheck } from "./workspace-reducer/environment.js";
import { settled } from "./workspace-reducer/shared.js";
import type { WorkspaceInput, WorkspaceTransition } from "./workspace-reducer/types.js";
import { viewPreferenceState } from "./view-preferences.js";
import { dockFor, emptyWorkspaceState, withDraft, type WorkspaceState } from "./workspace-state.js";
import { browserUrl, type BrowserTab } from "../domain/browser.js";
import { draftOf } from "./state/new-thread-draft.js";
import { sideChatIds } from "./state/side-chats.js";
import { capabilitiesFor, DEFAULT_ENGINE, type EngineStatus } from "../domain/agent-engine.js";
import { drawnUnder } from "../domain/coordination.js";
import { homeThread, isHome } from "../domain/home.js";
import type { Thread } from "../domain/thread.js";
import { legacyProjectId } from "../domain/project.js";
import { DEFAULT_EFFORT } from "../domain/run.js";
import { retainedThreads } from "../domain/thread-retention.js";
import type { ThreadStoreData } from "../domain/thread-storage.js";

/**
 * The workspace a store answer opens on, with its threads restored and any turn the last session cut
 * off ended, except those `resuming` carries on.
 */
export function stateFromData(data: ThreadStoreData, storageError: string | null = null, engineStatus: EngineStatus | null = null, resuming: ReadonlySet<string> = new Set()): WorkspaceState {
  const projects = data.lastFolder && !data.projects.some((project) => project.root === data.lastFolder)
    ? [...data.projects, { id: legacyProjectId(data.lastFolder), root: data.lastFolder }]
    : data.projects;
  const at = Date.now();
  const { threads, subagents, cutOff } = restoredThreads(retainedThreads(data.tasks, at));
  /** A thread under a coordinator is shown in the coordinator's dock, so the app never opens on one, nor on a Home not yet written to. */
  const opens = (thread: Thread) => !drawnUnder(threads, thread) && !(isHome(thread) && !thread.messages.length && !thread.historySummary);
  const firstThread = threads.find(opens);
  /** A reviewer's mode is the app's, not the user's, so the new-thread draft never takes it. */
  const draftThread = threads.find((thread) => opens(thread) && thread.role !== "reviewer");
  const firstProject = firstThread?.projectId ?? (firstThread ? null : projects.find((project) => project.root === data.lastFolder)?.id ?? null);
  const restored: WorkspaceState = withDraft({
    ...emptyWorkspaceState(storageError),
    engineStatus,
    threads: backfillSortIndex(threads),
    subagents,
    projects: backfillProjectSortIndex(projects),
    /** A store answering from an older build has no checkouts to hand over. */
    worktrees: data.worktrees ?? [],
    lastFolder: data.lastFolder,
    currentId: firstThread?.id ?? null,
    history: firstThread ? [firstThread.id] : [],
    historyIndex: firstThread ? 0 : -1,
    draftProjectId: firstProject,
  }, {
    engine: firstThread?.engine ?? DEFAULT_ENGINE,
    model: firstThread?.model,
    effort: firstThread?.effort ?? DEFAULT_EFFORT,
    policy: draftThread?.executionPolicy ?? "confirm",
    fastMode: firstThread?.fastMode ?? false,
  });
  return withCutOffTurnsEnded(restored, cutOff.filter((thread) => !resuming.has(thread.id)), at);
}

/**
 * The store answering the load a session opened with. The window is live and typed into while the
 * store is read, so threads and projects arrive into the session rather than replacing it: a draft,
 * an annotation, a run on its way out and a run already going all outlive the arrival.
 */
export function withStoreData(state: WorkspaceState, data: ThreadStoreData, resuming: ReadonlySet<string> = new Set()): WorkspaceState {
  /** The session may already hold the models its engines named, which the draft is held to. */
  const landing = stateFromData(data, null, state.engineStatus, resuming);
  /** Threads the answer cannot know about: a fork, which is never stored, and one just started here. */
  const held = sideChatIds(state);
  for (const taskId in state.activeRuns) held.add(taskId);
  for (const pendingId in state.pendingRuns) if (state.pendingRuns[pendingId]!.taskId) held.add(state.pendingRuns[pendingId]!.taskId!);
  for (const taskId of state.creatingWorktrees) held.add(taskId);
  const stored = new Set<string>(); for (const thread of landing.threads) stored.add(thread.id);
  const threads = [...landing.threads, ...state.threads.filter((thread) => held.has(thread.id) && !stored.has(thread.id))];
  const landingWorktreeIds = new Set<string>(); for (const worktree of landing.worktrees) landingWorktreeIds.add(worktree.id);
  const claimedWorktreeIds = new Set<string>(); for (const thread of threads) if (thread.worktreeId) claimedWorktreeIds.add(thread.worktreeId);
  /** A checkout the store has yet to hear about is still claimed here, so the session keeps its record. */
  const arrived: WorkspaceState = {
    ...state,
    threads,
    /** A thread the session is already following keeps its live feed; the rest take the stored one. */
    subagents: { ...landing.subagents, ...state.subagents },
    worktrees: [
      ...landing.worktrees,
      ...state.worktrees.filter((worktree) => !landingWorktreeIds.has(worktree.id) && claimedWorktreeIds.has(worktree.id)),
    ],
    projects: landing.projects,
    lastFolder: landing.lastFolder,
    storageError: landing.storageError,
    writable: landing.writable,
  };
  if (sessionStarted(arrived)) return arrived;
  return withDraft({
    ...arrived,
    currentId: landing.currentId,
    history: landing.history,
    historyIndex: landing.historyIndex,
    draftProjectId: landing.draftProjectId,
  }, draftOf(landing));
}

/**
 * Whether the session has gone anywhere of its own: it holds a thread, a project, a draft, or a run.
 * Only a session that has not takes the thread and the draft answers the store implies.
 */
function sessionStarted(state: WorkspaceState): boolean {
  return (state.currentId !== null && state.threads.some((thread) => thread.id === state.currentId))
    || state.draftProjectId !== null
    || Object.keys(state.prompts).length > 0
    || Object.keys(state.annotations).length > 0
    || Object.keys(state.pastes).length > 0
    || Object.keys(state.images).length > 0
    || Object.keys(state.files).length > 0
    || Object.keys(state.pendingRuns).length > 0;
}

/** Every workspace has a Home, which first runs on what a new thread here would. */
function withHome(state: WorkspaceState): WorkspaceState {
  const held = state.threads.find(isHome);
  if (held) {
    /** One from before Home kept when it was last written to was if it holds any conversation. */
    const usedAt = held.historySummary ? held.historySummary.lastAudibleAt : held.messages.at(-1)?.at;
    return held.home!.usedAt !== undefined || usedAt === undefined ? state : { ...state, threads: state.threads.map((thread) => thread === held ? { ...held, home: { ...held.home, usedAt } } : thread) };
  }
  const { engine, model, effort, policy, fastMode } = draftOf(state);
  const home = homeThread(crypto.randomUUID(), {
    engine,
    ...(model ? { model } : {}),
    effort,
    executionPolicy: policy,
    ...(capabilitiesFor(engine).fastMode ? { fastMode } : {}),
  }, Date.now());
  return { ...state, threads: [...state.threads, home] };
}

/** The store and the preferences arriving: composition, filling in every owner's state at once. */
export const STORE_LOAD_INPUTS = ["store.loaded", "store.absent", "preferences.loaded"] as const;
type StoreLoadInput = Extract<WorkspaceInput, { type: (typeof STORE_LOAD_INPUTS)[number] }>;

export function reduceStoreLoad(state: WorkspaceState, input: StoreLoadInput): WorkspaceTransition {
  switch (input.type) {
    case "store.loaded": {
      /** Only a turn the update itself cut off is carried on. */
      const resuming = new Set(input.data.tasks.filter((thread) => thread.runOpen && input.resuming?.includes(thread.id)).map((thread) => thread.id));
      const arrived = withStoreData(state, input.data, resuming);
      /** A thread that outlived its time in the archive goes as one cleared from it does. */
      const kept = new Set(arrived.threads.map((thread) => thread.id));
      const gone = input.data.tasks.filter((thread) => !kept.has(thread.id));
      const loaded = discardedLeads({ ...arrived, hiddenThreads: input.hiddenTasks ?? 0, restored: true }, gone);
      const opened = resumedAfterUpdate({ ...loaded, state: withHome(loaded.state) }, [...resuming]);
      return { ...opened, effects: [...opened.effects, ...projectFolderCheck(opened.state), ...subagentSessionsDropped(gone.flatMap((thread) => thread.subagents ?? []))] };
    }

    case "store.absent":
      return settled(withHome({ ...state, restored: true }));

    case "preferences.loaded": {
      /** A restored page keeps its record and gets its view back when the panel first shows it. */
      const docks = { ...state.docks };
      for (const [owner, urls] of Object.entries(input.preferences.browserTabs ?? {})) {
        const browserTabs = urls.flatMap((url): BrowserTab[] => {
          const loadable = browserUrl(url);
          return loadable ? [{ id: crypto.randomUUID(), url: loadable, title: "", loading: false, canGoBack: false, canGoForward: false }] : [];
        });
        if (browserTabs.length) docks[owner] = { ...dockFor(state, owner), browserTabs, browserTabId: browserTabs[0].id };
      }
      const computers = { ...state.computers, discardedLeads: input.preferences.discardedLeads ?? [] };
      const planUsage = { ...state.planUsage, dismissed: input.preferences.dismissedUsageWarnings ?? [] };
      return settled({ ...state, ...viewPreferenceState(input.preferences), browserImport: { ...state.browserImport, last: input.preferences.browserImport ?? null }, docks, computers, planUsage });
    }
  }
}
