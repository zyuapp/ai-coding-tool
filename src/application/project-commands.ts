import type { ProjectCommand, ViewCommand } from "../contracts/commands.js";
import { legacyProjectId, sameRoot, type Project } from "../domain/project.js";
import type { SavedSessionFolder } from "../domain/saved-session.js";
import type { ProjectFolder, WorkspaceRecord } from "../domain/workspace.js";
import { nameProject, nextProjectSortIndex } from "./project-order.js";
import type { WorkspaceState } from "./workspace-state.js";
import type { WorkspaceCommandResult } from "../contracts/workspace-result.js";
import type { ProjectsState } from "./state/projects.js";
import { ownFields, type SliceTransition, type Step } from "./workspace-reducer/slice.js";
import { folderMovedIn, navigationOf, projectOpenedIn } from "./workspace-reducer/thread-select.js";

/** What the folders on disk answered with. */
export type ProjectEvent =
  | { type: "project.opened"; workspace: WorkspaceRecord; unlisted?: true }
  /** The folder a project was moved to, now open. The project keeps its id, so its threads move with it. */
  | { type: "project.registered"; projectId: string; workspace: WorkspaceRecord; name?: string | null }
  | { type: "project.register-failed"; projectId: string; message: string }
  /** Where a project's folder is, seen without anyone asking for a move: renamed outside the app, gone, or back. */
  | ({ type: "project.folder-seen" } & ProjectFolder)
  /** A move of a project's folder done, with its new place, or not, with why. `taskId` is the thread it held up, and `then` what that goes on with. */
  | { type: "project.folder-landed"; projectId: string; workspace?: WorkspaceRecord; message?: string; taskId?: string; then?: string };

/** Opens a folder for a project that is already listed. One the user named rather than picked is only checked here. */
export type RegisterProjectEffect =
  | { type: "register-project"; projectId: string; root: string; name?: string | null }
  /** Asks the user where a project's folder is now. */
  | { type: "locate-project"; projectId: string }
  /** Moves a project's folder on disk, or takes it for moved when it is already there. */
  | { type: "move-project-folder"; projectId: string; workspaceId: string; root: string; taskId?: string; then?: string }
  /** Looks whether projects are still where they were. What it finds comes back as `project.folder-seen`. */
  | { type: "check-project-folders"; workspaceIds: string[] };

/** Everything that touches only the sidebar's folders: which there are, what they are called, where they point. */
export type ProjectInput =
  | Extract<ProjectCommand, { type: "project.edit" }>
  | Extract<ViewCommand, { type: "view.edit-project" }>
  | Extract<ProjectEvent, { type: "project.opened" | "project.registered" | "project.register-failed" }>;

/** The sidebar's folders as one input leaves them. Only the functions here make one. */
class ProjectsChange {
  private declare readonly owned: never;
  constructor(readonly view: ProjectsState) {}
}

export type ProjectsEdit = ProjectsChange;

export function projectsOf(state: ProjectsState): ProjectsEdit {
  return new ProjectsChange(ownFields<ProjectsState>(state, { projects: true, projectEdit: true }));
}

/** An id its folder makes, unless a project that has since moved away from that folder still goes by it. */
function newProjectId(listed: Project[], root: string) {
  const id = legacyProjectId(root);
  return listed.some((project) => project.id === id) ? `${id}#${crypto.randomUUID()}` : id;
}

/**
 * A folder just opened, listed under the project it already is or a new one. A project that was moved
 * no longer goes by the id its folder makes, so its folder finds it. Opening a folder outright lists it;
 * opening it only to start a thread leaves a listed one listed.
 */
export function openedIn(edit: ProjectsEdit, workspace: WorkspaceRecord, unlisted?: true): { projects: ProjectsEdit; id: string } {
  const listed = edit.view.projects;
  /** One renamed since comes back under the workspace it had. */
  const existing = listed.find((project) => project.workspaceId === workspace.id || sameRoot(project.root, workspace.root));
  const id = existing?.id ?? newProjectId(listed, workspace.root);
  const projects = existing
    ? listed.map((project) => {
      if (project.id !== id) return project;
      const { unlisted: _unlisted, missing: _found, ...opened } = { ...project, root: workspace.root, workspaceId: workspace.id };
      return unlisted && project.unlisted ? { ...opened, unlisted: true as const } : opened;
    })
    : [{ id, root: workspace.root, workspaceId: workspace.id, sortIndex: nextProjectSortIndex(listed), ...(unlisted ? { unlisted: true as const } : {}) }, ...listed];
  return { projects: new ProjectsChange({ ...edit.view, projects }), id };
}

/**
 * The project an imported thread belongs to: the one its folder already is, or a new one after every
 * other, since the user did not just open it. A folder that is gone is listed as missing.
 */
export function broughtIn(edit: ProjectsEdit, folder: SavedSessionFolder, workspace: WorkspaceRecord | undefined): { projects: ProjectsEdit; id: string } {
  const root = workspace?.root ?? folder.root;
  const listed = edit.view.projects;
  const existing = listed.find((project) => sameRoot(project.root, root));
  if (existing) return workspace ? openedIn(edit, workspace) : { projects: edit, id: existing.id };
  const id = newProjectId(listed, root);
  const sortIndex = Math.max(0, ...listed.map((project) => project.sortIndex ?? 0)) + 1;
  const project: Project = { id, root, sortIndex, ...(workspace ? { workspaceId: workspace.id } : { missing: true }) };
  return { projects: new ProjectsChange({ ...edit.view, projects: [...listed, project] }), id };
}

/** A project whose folder is gone, where nothing runs until it turns up. */
export function folderGoneIn(edit: ProjectsEdit, projectId: string): ProjectsEdit {
  return new ProjectsChange({ ...edit.view, projects: edit.view.projects.map((project) => project.id === projectId ? { ...project, missing: true as const } : project) });
}

/** A project in the folder it is in now, found again if it was missing. It keeps its id, so its threads go with it. */
function inFolder({ missing: _found, ...project }: Project, workspace: WorkspaceRecord): Project {
  return { ...project, root: workspace.root, workspaceId: workspace.id };
}

/** The last folder, when it was the one a project just left. */
function lastFolderFollowed(state: WorkspaceState, left: Project, root: string) {
  return state.lastFolder && sameRoot(state.lastFolder, left.root) ? [folderMovedIn(navigationOf(state), root)] : [];
}

/** A project whose folder is now at `workspace`, and the last folder with it when it was that one. */
export function folderMoved(state: WorkspaceState, projectId: string, workspace: WorkspaceRecord): Step {
  const left = state.projects.find((project) => project.id === projectId);
  if (!left) return {};
  const { view } = projectsOf(state);
  return { edits: [new ProjectsChange({ ...view, projects: view.projects.map((project) => project === left ? inFolder(project, workspace) : project) }), ...lastFolderFollowed(state, left, workspace.root)] };
}

/** The folder editor, closed. */
export function editorClosedIn(edit: ProjectsEdit): ProjectsEdit {
  return new ProjectsChange({ ...edit.view, projectEdit: null });
}

/** A folder opened, with the window on a fresh draft there. */
export function projectOpened(state: WorkspaceState, workspace: WorkspaceRecord, unlisted?: true): Step {
  const opened = openedIn(projectsOf(state), workspace, unlisted);
  return { edits: [opened.projects, projectOpenedIn(navigationOf(state), opened.id, workspace.root)], clearsError: true };
}

/** The folder editor once a save of this folder has moved on: untouched unless this folder is the one open in it. */
function editorAfter(state: WorkspaceState, projectId: string, next: ProjectsState["projectEdit"]): ProjectsState["projectEdit"] {
  return state.projectEdit?.projectId === projectId ? next : state.projectEdit;
}

export function reduceProjects(state: WorkspaceState, input: ProjectInput): SliceTransition<ProjectsState> {
  switch (input.type) {
    case "project.opened":
      return projectOpened(state, input.workspace, input.unlisted);

    case "project.edit": {
      const project = state.projects.find((item) => item.id === input.projectId);
      if (!project) return {};
      const root = input.root?.trim();
      /** Only a folder that differs from the one the project already has is worth opening again. */
      if (!root || (sameRoot(root, project.root) && !project.missing)) {
        return { patch: { projects: nameProject(state.projects, project.id, input.name), projectEdit: editorAfter(state, project.id, null) }, closesMenu: true, clearsError: true };
      }
      return {
        patch: { projectEdit: editorAfter(state, project.id, { projectId: project.id, saving: true, error: null }) },
        /** A name typed beside the folder lands with it, so a directory that cannot be opened keeps both. */
        effects: [{ type: "register-project", projectId: project.id, root, ...(input.name === undefined ? {} : { name: input.name }) }],
      };
    }

    case "project.registered": {
      const project = state.projects.find((item) => item.id === input.projectId);
      if (!project) return { patch: { projectEdit: editorAfter(state, input.projectId, null) } };
      const moved = state.projects.map((item) => item.id === project.id ? inFolder(item, input.workspace) : item);
      return {
        patch: { projects: nameProject(moved, project.id, input.name), projectEdit: editorAfter(state, project.id, null) },
        edits: lastFolderFollowed(state, project, input.workspace.root),
        closesMenu: true,
        clearsError: true,
      };
    }

    case "project.register-failed": {
      const result: WorkspaceCommandResult = { ok: false, message: input.message };
      if (state.projectEdit?.projectId !== input.projectId) return { refusal: input.message };
      return { patch: { projectEdit: { ...state.projectEdit, saving: false, error: input.message } }, result };
    }

    case "view.edit-project": {
      if (!input.projectId) return { patch: { projectEdit: null } };
      if (!state.projects.some((project) => project.id === input.projectId)) return {};
      return { patch: { projectEdit: { projectId: input.projectId, saving: false, error: null } }, closesMenu: true };
    }
  }
}

/**
 * A project opened only to start a thread joins the sidebar once a thread starts there, and is let
 * go once the draft moves elsewhere without one.
 */
export function settledUnlisted(before: WorkspaceState, state: WorkspaceState): WorkspaceState {
  if (before.threads === state.threads && before.projects === state.projects && before.draftProjectId === state.draftProjectId) return state;
  const unlisted = state.projects.filter((project) => project.unlisted);
  if (!unlisted.length) return state;
  const listed = new Set(unlisted.filter((project) => state.threads.some((thread) => thread.projectId === project.id)).map((project) => project.id));
  const dropped = new Set(unlisted.filter((project) => !listed.has(project.id) && project.id !== state.draftProjectId).map((project) => project.id));
  if (!listed.size && !dropped.size) return state;
  const projects = state.projects.flatMap((project) => {
    if (dropped.has(project.id)) return [];
    if (!listed.has(project.id)) return [project];
    const { unlisted: _unlisted, ...kept } = project;
    return [kept];
  });
  if (!dropped.size) return { ...state, projects };
  /** The last folder comes back listed on launch, so one let go stops being it. */
  const lastFolder = state.projects.some((project) => dropped.has(project.id) && state.lastFolder !== null && sameRoot(project.root, state.lastFolder)) ? null : state.lastFolder;
  return { ...state, projects, lastFolder };
}
