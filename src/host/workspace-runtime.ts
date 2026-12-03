import { emptyWorkspaceState, shownThreadTab, type WorkspaceState } from "../application/workspace-state.js";
import { stateFromData } from "../application/workspace-load.js";
import { threadLists } from "../application/thread-activity.js";
import { remoteUnreadCount } from "../application/computers.js";
import { reduce, type WorkspaceInput } from "../application/workspace-reducer.js";
import { executeWorkspaceInput, type WorkspaceExecution } from "../application/workspace-execution.js";
import type { KeyValueStorage } from "../application/task-store.js";
import { createTaskStore, createDraftPersistence } from "./draft-persistence.js";
import { loadViewPreferences } from "./view-preferences-store.js";
import { createRuntimeInputs } from "./runtime-inputs.js";
import { screenOf } from "../application/input-scope.js";
import { createSnoozeTimer } from "./snooze-timer.js";
import { createToastTimers } from "./toast-timers.js";
import { createRuntimeHistory } from "./runtime-history.js";
import { errorMessage } from "../contracts/errors.js";
import { releaseThreadWaiters, type ThreadWaiter } from "./thread-requests.js";
import { nextMobileUpdates, noPhoneViews, seenOnPhones } from "./mobile-bridge.js";
import type { EnvironmentRefreshEffect } from "./effect-host.js";
import { runWorkspaceEffect } from "./workspace-effects.js";
import { subscribeWorkspaceRuntime } from "./runtime-subscriptions.js";
import type { WorkspaceRuntimeHost } from "./runtime-desktop.js";
import { drainLatestPersistence, hasPersistenceChanges, persistedStoreState, persistenceState, type PersistenceQueue } from "./workspace-persistence.js";
import { localThreadReader } from "./thread-reads.js";

function initialState(storage: KeyValueStorage, viewportWidth: number | undefined): WorkspaceState {
  const loaded = createTaskStore(storage).load();
  const state = loaded.ok ? stateFromData(loaded.data) : emptyWorkspaceState(loaded.errors.join(" "));
  return reduce(state, { type: "preferences.loaded", preferences: loadViewPreferences(storage, viewportWidth) }).state;
}

/** Holds a promise in the set until it settles. */
function trackUntilSettled(set: Set<Promise<unknown>>, promise: Promise<unknown>) {
  set.add(promise);
  void promise.finally(() => set.delete(promise));
}

/** A promise and the function that resolves it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Threads this change put on screen, which load their transcripts behind the loading state they show meanwhile. */
function cameOnScreen(previous: WorkspaceState, next: WorkspaceState): string[] {
  if (next.currentId === previous.currentId && next.docks === previous.docks) return [];
  const shown: string[] = [];
  if (next.currentId && next.currentId !== previous.currentId) shown.push(next.currentId);
  const tab = shownThreadTab(next);
  if (tab && tab !== shownThreadTab(previous)) shown.push(tab);
  return shown;
}

/** State, effects and durability have one lifetime, independent of whatever displays them. */
export function createWorkspaceRuntime(host: WorkspaceRuntimeHost) {
  const { desktop } = host;
  let state = initialState(host.storage, host.viewportWidth);
  let persistenceReady = false;
  let started: Promise<void> | null = null;
  let subscriptions: ReturnType<typeof subscribeWorkspaceRuntime> | null = null;
  const effectsInFlight = new Set<Promise<unknown>>();
  const environmentPoll = createEnvironmentPoll(() => void dispatch({ type: "view.refresh-environment" }));
  let generation = 0;
  let disposed = false;
  let badgeCount = -1;
  const listeners = new Set<() => void>();
  const persistence: PersistenceQueue = { persisted: null, pending: null, inFlight: null };
  const waiters = { current: [] as ThreadWaiter[] };
  const environmentRefreshes = { current: new Map<string, EnvironmentRefreshEffect | null>() };
  const phones = noPhoneViews();
  /** Settles once the store and drafts are in, before the current thread's history; never rejects. */
  const loaded = deferred();
  const drafts = createDraftPersistence(host.storage, () => state, dispatch);
  const snoozeTimer = createSnoozeTimer((at) => { void dispatch({ type: "snoozes.elapsed", at }); });
  const limitTimer = createSnoozeTimer((at) => { void dispatch({ type: "limits.elapsed", at }); });
  const idleCompactionTimer = createSnoozeTimer((at) => { void dispatch({ type: "idle-compaction.due", at }); });
  const toastTimers = createToastTimers((id) => { void dispatch({ type: "view.dismiss-toast", id }); });
  const history = createRuntimeHistory({ state: () => state, load: (taskId) => desktop.loadThreadMessages(taskId), search: (search, taskIds) => desktop.searchThreadMessages(search, taskIds), dispatch: (input) => rawExecute(input).completed.then(() => undefined), persistence });
  const inputs = createRuntimeInputs({
    generation: () => generation,
    active: (current) => !disposed && generation === current,
    screen: () => screenOf(state),
    history,
    execute: rawExecute,
    track: (completed) => trackUntilSettled(effectsInFlight, completed),
  });

  function refreshPhones() {
    if (disposed) return;
    for (const { sessionId, update } of nextMobileUpdates(phones, state, Date.now())) desktop.publishMobileView(update, sessionId);
  }

  function commit(next: WorkspaceState, input: WorkspaceInput) {
    if (disposed || next === state) return;
    const previous = state;
    state = next;
    if (next.prompts !== previous.prompts) drafts.changed();
    releaseThreadWaiters(waiters, next);
    if (badgeCount === -1 || next.threads !== previous.threads || next.sideChats !== previous.sideChats || next.computers.paired !== previous.computers.paired || next.computers.filter !== previous.computers.filter) {
      const count = threadLists(next).unreadCount + remoteUnreadCount(next.computers);
      if (count !== badgeCount) desktop.setBadgeCount(count);
      badgeCount = count;
    }
    refreshPhones();
    for (const taskId of seenOnPhones(phones, previous, next)) queueMicrotask(() => void dispatch({ type: "task.seen", taskId }));
    for (const listener of listeners) listener();
    if (started) refreshEnvironment();
    for (const taskId of cameOnScreen(previous, next)) {
      trackUntilSettled(effectsInFlight, history.hydrate(taskId).catch((error) => rawExecute({ type: "action.failed", message: errorMessage(error) }).completed));
    }
    if (!persistenceReady || !next.writable || next.storageError || (input.type === "subagent.activity.loaded" || input.type === "store.thread-loaded")) return;
    if (!hasPersistenceChanges(persistenceState(previous), persistenceState(next))) return;
    persistence.pending = persistenceState(next);
    void drainLatestPersistence(persistence, desktop.persistTaskStore).catch(storageFailed);
  }

  function storageFailed(error: unknown) {
    persistenceReady = false;
    void dispatch({ type: "store.failed", message: errorMessage(error) });
  }

  function rawExecute(input: WorkspaceInput): WorkspaceExecution {
    const executionGeneration = generation;
    const execution = executeWorkspaceInput(input, {
      state: () => state,
      active: () => !disposed && generation === executionGeneration,
      commit,
      prepare: async (input) => { for (const taskId of history.needed(input)) await history.hydrate(taskId); },
      track: (work) => trackUntilSettled(effectsInFlight, work),
      perform: (effect, dispatch) => runWorkspaceEffect(effect, { dispatch, desktop, storage: host.storage, environmentRefreshes, scheduleSnoozeExpiry: snoozeTimer.schedule, scheduleLimitReset: limitTimer.schedule, scheduleIdleCompaction: idleCompactionTimer.schedule, scheduleToastDismissal: toastTimers.schedule, surface: host.surface }),
    });
    trackUntilSettled(effectsInFlight, execution.completed);
    return execution;
  }

  function dispatch(input: WorkspaceInput): Promise<void> { return inputs.execute(input).completed.then(() => undefined); }

  function refreshEnvironment() {
    const thread = state.threads.find((item) => item.id === state.currentId);
    const run = state.currentId ? state.activeRuns[state.currentId]?.runId : undefined;
    environmentPoll.update([state.currentId, state.draftProjectId, thread?.worktreeId, state.projects, run], run !== undefined);
  }

  async function initialize(currentGeneration: number) {
    try {
      const data = await desktop.loadTaskStore();
      if (disposed || generation !== currentGeneration) return;
      persistence.persisted = data ? persistedStoreState(data) : null;
      if (data) await dispatch({ type: "store.loaded", data, hiddenTasks: data.hiddenTasks, ...(data.resumeAfterUpdate ? { resuming: data.resumeAfterUpdate } : {}) });
      else await dispatch({ type: "store.absent" });
      await drafts.restore();
      loaded.resolve();
      if (state.currentId) await history.hydrate(state.currentId).catch((error) => rawExecute({ type: "action.failed", message: errorMessage(error) }).completed);
      if (disposed || generation !== currentGeneration) return;
      persistence.pending = persistenceState(state);
      persistenceReady = true;
      await drainLatestPersistence(persistence, desktop.persistTaskStore);
    } catch (error) {
      if (!disposed && generation === currentGeneration) storageFailed(error);
    } finally { loaded.resolve(); }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    execute: inputs.execute,
    dispatch,
    queryThreads: localThreadReader(() => state, history.prepareThreadRequest, () => subscriptions?.flush(), () => disposed),
    setViewVisible: (visible: boolean) => environmentPoll.setVisible(visible, started !== null),
    setViewInUse: (inUse: boolean) => environmentPoll.setInUse(inUse, started !== null),
    /** Reads the stored drafts again, for text that arrived in storage after the start. */
    restoreDrafts: () => drafts.restore(),
    loaded: loaded.promise,
    start() {
      if (started) return started;
      disposed = false;
      // Subscriptions can start effects immediately; their replies belong to this generation.
      generation += 1;
      subscriptions = subscribeWorkspaceRuntime({ state: () => state, dispatch, execute: inputs.execute, waiters, prepareThreadRequest: history.prepareThreadRequest, hydrate: history.hydrate, phones, refreshPhones, desktop, frame: host.frame });
      started = initialize(generation);
      refreshEnvironment();
      return started;
    },
    async flush() {
      await started;
      subscriptions?.flush();
      await inputs.settled();
      while (effectsInFlight.size) await Promise.all([...effectsInFlight]);
      drafts.flush();
      if (state.storageError) {
        if (!persistence.pending) throw new Error(state.storageError);
        persistence.pending = persistenceState(state);
        await drainLatestPersistence(persistence, desktop.persistTaskStore);
        persistenceReady = true;
        await rawExecute({ type: "store.persisted" }).completed;
        persistence.pending = persistenceState(state);
      }
      await drainLatestPersistence(persistence, desktop.persistTaskStore);
    },
    dispose() {
      disposed = true;
      loaded.resolve();
      subscriptions?.stop();
      subscriptions = null;
      environmentPoll.stop();
      drafts.dispose();
      snoozeTimer.dispose(); limitTimer.dispose(); idleCompactionTimer.dispose(); toastTimers.dispose();
      started = null;
      generation += 1;
      history.invalidate();
      inputs.reset();
      effectsInFlight.clear();
    },
  };
}

export type WorkspaceRuntime = ReturnType<typeof createWorkspaceRuntime>;

/**
 * Asks Git about the checkout in front at once, then on a timer: often during a run someone is
 * watching, rarely otherwise. Git is polled only while the window can show the answer; a run's end
 * reads it regardless.
 */
function createEnvironmentPoll(refresh: () => void) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inputs: unknown[] = [];
  let running = false;
  let visible = true;
  let inUse = true;
  function restart(read = true) {
    clearInterval(timer);
    timer = undefined;
    if (!visible) return;
    if (read) refresh();
    timer = setInterval(refresh, running ? (inUse ? 2_000 : 10_000) : 15_000);
  }
  return {
    update(next: unknown[], run: boolean) {
      if (next.length === inputs.length && next.every((value, index) => value === inputs[index])) return;
      inputs = next;
      running = run;
      restart();
    },
    setVisible(next: boolean, active: boolean) {
      if (next === visible) return;
      visible = next;
      if (active) restart();
    },
    setInUse(next: boolean, active: boolean) {
      if (next === inUse) return;
      inUse = next;
      if (active && running) restart(false);
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      inputs = [];
    },
  };
}
