/** A thread moving into another project, and a project's folder moving to another place on disk. */
import type { ProjectCommand, TaskCommand } from "../../contracts/commands.js";
import { createConversationMessage, createFailureMessage } from "../../domain/conversation.js";
import { isHome } from "../../domain/home.js";
import { findProject, projectName, sameRoot, type Project } from "../../domain/project.js";
import type { RunStatus } from "../../domain/run.js";
import type { Thread } from "../../domain/thread.js";
import { folderGoneIn, folderMoved, projectsOf } from "../project-commands.js";
import { isWorking } from "../thread-activity.js";
import { leavingThreadIds, projectFor, threadWorkspaceId } from "../thread-location.js";
import type { WorkspaceState } from "../workspace-state.js";
import { diffReread } from "./diff-reads.js";
import { ARCHIVED_MOVE_ERROR, HOME_FIXED_ERROR, MISSING_FOLDER_ERROR, MISSING_PROJECT_ERROR, MOVING_PROJECT_ERROR, WORKTREE_CREATING_ERROR, WORKTREE_PINS_PROJECT_ERROR, WORKTREE_RELEASING_ERROR, WORKTREE_RUNNING_ERROR } from "./errors.js";
import { drained } from "./run-queue.js";
import { now, targetId } from "./shared.js";
import { afterward, andThen, inTurn, type Step } from "./slice.js";
import { enteredProjectIn, saidIn, threadsOf } from "./thread-edits.js";
import { createdIn, creatingWorktree, moveAfterRunIn, worktreesOf } from "./worktree-claims.js";
import { followUpQueued, moveAfterRunDropped, worktreeMoveSettled } from "./worktree-moves.js";
import type { WorkspaceEvent, WorkspaceInput } from "./types.js";

/** The project a move lands in: null when the thread is already there, or why it cannot go. */
function arrival(state: WorkspaceState, thread: Thread, reference: string): Project | null | string {
  if (isHome(thread)) return HOME_FIXED_ERROR;
  if (thread.archivedAt !== undefined) return ARCHIVED_MOVE_ERROR;
  const found = findProject(state.projects, reference);
  if ("error" in found) return found.error;
  if (found.project.id === thread.projectId) return null;
  if (thread.worktreeId) return WORKTREE_PINS_PROJECT_ERROR;
  if (found.project.missing) return MISSING_FOLDER_ERROR;
  return found.project.workspaceId ? found.project : MISSING_PROJECT_ERROR;
}

/** The thread listed and working in `project`, its transcript whole and its session forked on its next run. */
function entered(state: WorkspaceState, thread: Thread, project: Project): Step {
  const left = projectFor(state, thread);
  const note = createConversationMessage("system", `Moved to ${projectName(project)}. Files already made stay ${left ? `in ${projectName(left)}` : "where they are"}.`, project.root);
  return andThen(state, { edits: [enteredProjectIn(threadsOf(state), thread.id, project.id, note, now)] }, (next) => {
    const reread = diffReread(next, thread.id);
    const workspaceId = threadWorkspaceId(next, next.threads.find((item) => item.id === thread.id));
    return workspaceId ? { ...reread, effects: [...reread.effects ?? [], { type: "refresh-environment", workspaceId, taskId: thread.id, followUp: true }] } : reread;
  });
}

function projectEntered(state: WorkspaceState, input: Extract<TaskCommand, { type: "task.move-project" }>): Step {
  const taskId = targetId(state, input.taskId);
  const thread = state.threads.find((item) => item.id === taskId);
  if (!thread) return { refusal: "No thread to move." };
  if (state.creatingWorktrees.includes(thread.id)) return { refusal: WORKTREE_CREATING_ERROR };
  if (leavingThreadIds(state).has(thread.id)) return { refusal: WORKTREE_RELEASING_ERROR };
  const project = arrival(state, thread, input.project);
  if (typeof project === "string") return { refusal: project };
  /** Asking for where the thread already is takes back a move it was waiting to make. */
  if (project === null) return moveAfterRunDropped(state, thread.id);
  if (isWorking(state, thread.id)) {
    if (!input.afterRun || !state.activeRuns[thread.id]) return { refusal: WORKTREE_RUNNING_ERROR };
    return waiting(state, thread.id, { destination: { kind: "project", id: project.id }, ...(input.then ? { then: input.then } : {}) });
  }
  return { clearsError: true, ...andThen(state, moveAfterRunDropped(state, thread.id), (next) => entered(next, thread, project)) };
}

function waiting(state: WorkspaceState, taskId: string, move: WorkspaceState["movesAfterRun"][string]): Step {
  return { clearsError: true, edits: [moveAfterRunIn(worktreesOf(state), taskId, move)] };
}

/** The other threads at work anywhere in a project, whose folder would move out from under them. */
function othersWorking(state: WorkspaceState, projectId: string, taskId: string | undefined) {
  return state.threads.some((thread) => thread.projectId === projectId && thread.id !== taskId && isWorking(state, thread.id));
}

/** Moves a project's folder on disk. A thread working in it, asking for that, goes with it once its run ends. */
function projectFolderMove(state: WorkspaceState, input: Extract<ProjectCommand, { type: "project.move-folder" }>): Step {
  const project = state.projects.find((item) => item.id === input.projectId);
  if (!project?.workspaceId) return { refusal: MISSING_PROJECT_ERROR };
  const { afterRun: taskId, then, root } = input;
  if (othersWorking(state, project.id, taskId)) return { refusal: MOVING_PROJECT_ERROR };
  if (taskId !== undefined && state.activeRuns[taskId]) return waiting(state, taskId, { destination: { kind: "folder", projectId: project.id, root }, ...(then ? { then } : {}) });
  return { clearsError: true, effects: [{ type: "move-project-folder", projectId: project.id, workspaceId: project.workspaceId, root }] };
}

/**
 * What a thread asked to happen once its run ends, now that it has. Whatever changed meanwhile is
 * checked again, and a move that can no longer happen says so, dropping what the thread said it would
 * go on with there. A run the user stopped still moves, and goes no further.
 */
export function moveAfterRunSettled(state: WorkspaceState, taskId: string, status: RunStatus): Step {
  const move = state.movesAfterRun[taskId];
  if (!move) return {};
  const { destination } = move;
  if (destination.kind !== "project" && destination.kind !== "folder") return worktreeMoveSettled(state, taskId, destination, status, move.then);
  const then = status === "cancelled" ? undefined : move.then;
  const dropping = moveAfterRunDropped(state, taskId);
  const rest = afterward(state, dropping);
  const thread = rest.threads.find((item) => item.id === taskId);
  if (!thread || thread.archivedAt !== undefined) return dropping;
  const stays = (why: string) => andThen(state, dropping, (next) => ({ edits: [saidIn(threadsOf(next), taskId, createFailureMessage(`Did not move. ${why}`), now())] }));
  if (destination.kind === "project") {
    const project = arrival(rest, thread, destination.id);
    if (typeof project === "string") return stays(project);
    return inTurn(state, dropping, [(next) => project ? entered(next, thread, project) : {}, (next) => followUpQueued(next, taskId, then, "project")]);
  }
  const project = rest.projects.find((item) => item.id === destination.projectId);
  if (!project?.workspaceId) return stays(MISSING_PROJECT_ERROR);
  if (othersWorking(rest, project.id, taskId)) return stays(MOVING_PROJECT_ERROR);
  const { id: projectId, workspaceId } = project;
  /** What is queued behind the run waits, as it does for a checkout being made, so it never starts in a folder on its way elsewhere. */
  return andThen(state, dropping, (next) => ({ ...creatingWorktree(next, taskId), effects: [{ type: "move-project-folder", projectId, workspaceId, root: destination.root, taskId, ...(then ? { then } : {}) }] }));
}

/** A project's folder landed in its new place, or could not go. The thread that waited for it runs what it had queued either way, and what it said it would do next only once it moved. */
function projectFolderLanded(state: WorkspaceState, input: Extract<WorkspaceEvent, { type: "project.folder-landed" }>): Step {
  const { taskId, workspace, projectId } = input;
  const landed: Step = workspace
    ? { ...folderMoved(state, projectId, workspace), result: { ok: true, projectId } }
    : { result: { ok: false, message: input.message ?? "The folder could not be moved." } };
  if (taskId === undefined) return workspace ? landed : { refusal: input.message ?? "The folder could not be moved." };
  const note = workspace ? createConversationMessage("system", "Moved the project’s folder.", workspace.root) : createFailureMessage(`Did not move. ${input.message}`);
  return inTurn(state, landed, [
    (next) => ({ edits: [createdIn(worktreesOf(next), taskId), saidIn(threadsOf(next), taskId, note, now())] }),
    (next) => workspace ? followUpQueued(next, taskId, input.then, "folder") : {},
    (next) => drained(next, taskId, "deliver"),
  ]);
}

/** Where a project's folder was found to be, or that it is gone. The app looked; nobody asked for a move. */
function projectFolderSeen(state: WorkspaceState, input: Extract<WorkspaceEvent, { type: "project.folder-seen" }>): Step {
  const { workspace, missing } = input;
  const project = state.projects.find((item) => item.workspaceId === workspace.id);
  if (!project) return {};
  if (!missing) return sameRoot(project.root, workspace.root) && !project.missing ? {} : folderMoved(state, project.id, workspace);
  return project.missing ? {} : { edits: [folderGoneIn(projectsOf(state), project.id)] };
}

export const PROJECT_MOVE_INPUTS = ["task.move-project", "project.move-folder", "project.folder-landed", "project.folder-seen"] as const;

export function reduceProjectMoves(state: WorkspaceState, input: Extract<WorkspaceInput, { type: (typeof PROJECT_MOVE_INPUTS)[number] }>): Step {
  switch (input.type) {
    case "task.move-project": return projectEntered(state, input);
    case "project.move-folder": return projectFolderMove(state, input);
    case "project.folder-landed": return projectFolderLanded(state, input);
    case "project.folder-seen": return projectFolderSeen(state, input);
  }
}
