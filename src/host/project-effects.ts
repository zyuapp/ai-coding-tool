import { errorMessage } from "../contracts/errors.js";
import type { EffectHandlers, EffectHost, EnvironmentRefreshEffect } from "./effect-host.js";
import type { HostModule } from "./host-module.js";

const directoryRequests = new WeakMap<object, object>();

/** One Git scan per checkout. A tick during a slow scan replaces the one follow-up still needed. */
async function refreshEnvironment(first: EnvironmentRefreshEffect, host: EffectHost) {
  const { dispatch, environmentRefreshes } = host;
  if (environmentRefreshes.current.has(first.workspaceId)) {
    environmentRefreshes.current.set(first.workspaceId, first);
    return;
  }
  environmentRefreshes.current.set(first.workspaceId, null);
  let effect: EnvironmentRefreshEffect | null = first;
  try {
    while (effect) {
      try {
        const result = await host.desktop.changedFiles(effect.workspaceId, !effect.followUp);
        await dispatch({ type: "environment.updated", workspaceId: effect.workspaceId, ...(effect.taskId ? { taskId: effect.taskId } : {}), ...(effect.runId ? { runId: effect.runId } : {}), result });
      } catch (error) {
        await dispatch({ type: "environment.updated", workspaceId: effect.workspaceId, result: { status: "error", message: errorMessage(error) } });
      }
      effect = environmentRefreshes.current.get(first.workspaceId) ?? null;
      environmentRefreshes.current.set(first.workspaceId, null);
    }
  } finally {
    environmentRefreshes.current.delete(first.workspaceId);
  }
}

/** One folder looked for on disk, without the Git scan of every other checkout. */
async function readWorktree(root: string, { dispatch, desktop }: EffectHost) {
  try {
    const found = await desktop.listManagedWorktrees(root);
    await dispatch({ type: "worktree.read", root, worktree: found.find((item) => item.root === root) ?? null });
  } catch (error) {
    await dispatch({ type: "worktrees.failed", message: errorMessage(error) });
  }
}

/** The project's folder, its checkouts, and what Git says about them. */
export const projectEffects = {
  "add-project": async (effect, { dispatch, desktop }) => {
    const asked = { ...(effect.request === undefined ? {} : { request: effect.request }), ...(effect.quiet ? { quiet: true as const } : {}) };
    try {
      const { clone, create } = effect;
      const workspace = await desktop.registerProject(effect.root, { ...(clone === undefined ? {} : { clone }), ...(create ? { create } : {}) });
      await dispatch({ type: "project.added", workspace, ...asked, ...(effect.start ? { start: true as const } : {}) });
    } catch (error) {
      await dispatch({ type: "project.add-finished", ...asked, error: errorMessage(error) });
    }
  },

  "project-add.pick": async (effect, { dispatch, desktop }) => {
    try {
      const workspace = await desktop.openFolder();
      await dispatch({ type: "project.path-picked", request: effect.request, ...(workspace ? { root: workspace.root } : {}) });
    } catch (error) {
      await dispatch({ type: "project.path-picked", request: effect.request, error: errorMessage(error) });
    }
  },

  "project-add.directories": async (effect, { dispatch, desktop }) => {
    const pending = {};
    directoryRequests.set(desktop, pending);
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (directoryRequests.get(desktop) !== pending) return;
    try {
      const directories = await desktop.directories(effect.prefix, effect.computerId);
      await dispatch({ type: "project.directories", request: effect.request, directories });
    } catch (error) {
      await dispatch({ type: "project.directories", request: effect.request, directories: [], error: errorMessage(error) });
    } finally {
      if (directoryRequests.get(desktop) === pending) directoryRequests.delete(desktop);
    }
  },

  "pick-project": async (_effect, { dispatch, desktop }) => {
    try {
      const workspace = await desktop.openFolder();
      if (workspace) await dispatch({ type: "project.opened", workspace });
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  "register-project": async (effect, { dispatch, desktop }) => {
    try {
      const workspace = await desktop.registerProject(effect.root);
      await dispatch({ type: "project.registered", projectId: effect.projectId, workspace, ...(effect.name === undefined ? {} : { name: effect.name }) });
    } catch (error) {
      await dispatch({ type: "project.register-failed", projectId: effect.projectId, message: errorMessage(error) });
    }
  },

  "locate-project": async ({ projectId }, { dispatch, desktop }) => {
    try {
      const workspace = await desktop.openFolder();
      if (workspace) await dispatch({ type: "project.registered", projectId, workspace });
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  "move-project-folder": async ({ projectId, workspaceId, root, taskId, then }, { dispatch, desktop }) => {
    const asked = { projectId, ...(taskId === undefined ? {} : { taskId }), ...(then === undefined ? {} : { then }) };
    try {
      await dispatch({ type: "project.folder-landed", ...asked, workspace: await desktop.moveProjectFolder(workspaceId, root) });
    } catch (error) {
      await dispatch({ type: "project.folder-landed", ...asked, message: errorMessage(error) });
    }
  },

  "check-project-folders": (effect, { desktop }) => desktop.checkProjectFolders(effect.workspaceIds),

  "create-worktree": async (effect, { dispatch, desktop }) => {
    try {
      const worktree = await desktop.createWorktree({ projectRoot: effect.projectRoot, carryChanges: !effect.move });
      if (effect.name) worktree.name = effect.name;
      await dispatch({ type: "worktree.created", taskId: effect.taskId, worktree, move: effect.move, projectId: effect.projectId, ...(effect.then ? { then: effect.then } : {}) });
    } catch (error) {
      await dispatch({ type: "worktree.failed", taskId: effect.taskId, message: `Could not create the worktree: ${errorMessage(error)}` });
    }
  },

  "release-worktree": async (effect, { dispatch, desktop }) => {
    try {
      const snapshot = await desktop.releaseWorktree({
        worktreeId: effect.worktreeId,
        root: effect.root,
        taskId: effect.taskId,
        title: effect.title,
        release: "returned-to-local",
      });
      await dispatch({ type: "worktree.released", taskId: effect.taskId, snapshot });
    } catch (error) {
      await dispatch({ type: "worktree.release-failed", taskId: effect.taskId, message: errorMessage(error) });
    }
  },

  "list-worktrees": async (_effect, { dispatch, desktop }) => {
    try {
      const since = Date.now();
      await dispatch({ type: "worktrees.loaded", worktrees: await desktop.listManagedWorktrees(), since });
    } catch (error) {
      await dispatch({ type: "worktrees.failed", message: errorMessage(error) });
    }
  },

  "read-worktree": (effect, host) => readWorktree(effect.root, host),

  "reveal-worktree": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.revealWorktree(effect.root);
    } catch (error) {
      await dispatch({ type: "worktrees.failed", message: errorMessage(error) });
    }
  },

  "delete-worktree": async (effect, host) => {
    const { dispatch, desktop } = host;
    try {
      const snapshot = await desktop.releaseWorktree({
        worktreeId: effect.worktreeId,
        root: effect.root,
        taskId: null,
        title: effect.title,
        release: "deleted",
        missingOnly: effect.missingOnly,
      });
      await dispatch({ type: "worktree.deleted", worktreeId: effect.worktreeId, root: effect.root, snapshot, missingOnly: effect.missingOnly });
    } catch (error) {
      await dispatch({ type: "worktrees.failed", root: effect.root, message: errorMessage(error) });
      /** A folder that turned out to be there goes back on the list, so asking again deletes it. */
      if (effect.missingOnly) await readWorktree(effect.root, host);
    }
  },

  "refresh-environment": (effect, host) => refreshEnvironment(effect, host),

  /** A checkout GitHub cannot be asked about keeps the answer it has; the next ask tries again. */
  "read-pull-request": async (effect, { dispatch, desktop }) => {
    try {
      const answer = await desktop.pullRequest(effect.workspaceId);
      await dispatch({ type: "pull-request.answered", workspaceId: effect.workspaceId, branch: effect.branch, read: effect.read, ...(effect.members ? { members: true as const } : {}), answer });
    } catch {
      return;
    }
  },

  "read-diff": async (effect, { dispatch, desktop }) => {
    try {
      const result = await desktop.diffSummary(effect.workspaceId, effect.range, effect.ignoreWhitespace);
      await dispatch({ type: "diff.loaded", owner: effect.owner, workspaceId: effect.workspaceId, range: effect.range, result });
    } catch (error) {
      await dispatch({
        type: "diff.loaded",
        owner: effect.owner,
        workspaceId: effect.workspaceId,
        range: effect.range,
        result: { status: "error", message: errorMessage(error) },
      });
    }
  },

  "checkout-branch": async (effect, { dispatch, desktop }) => {
    let message: string | undefined;
    try {
      if (effect.create) await desktop.createBranch(effect.workspaceId, effect.branch);
      await desktop.checkoutBranch(effect.workspaceId, effect.branch);
    } catch (error) {
      message = errorMessage(error);
    }
    await dispatch({ type: "checkout.finished", ...(message === undefined ? {} : { message }) });
  },
} satisfies Partial<EffectHandlers>;

export const projectHost = {
  effects: projectEffects,
  subscribe: (host) => {
    const stops = [
      host.desktop.onOpenProject((workspace) => void host.dispatch({ type: "project.opened", workspace })),
      host.desktop.onProjectFolder((folder) => void host.dispatch({ type: "project.folder-seen", ...folder })),
    ];
    return () => { for (const stop of stops) stop(); };
  },
} satisfies HostModule;
