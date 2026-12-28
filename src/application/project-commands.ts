import type { ProjectCommand, ViewCommand } from "../contracts/commands.js";
import { legacyProjectId, sameRoot, type Project } from "../domain/project.js";
import type { SavedSessionFolder } from "../domain/saved-session.js";
import type { WorkspaceRecord } from "../domain/workspace.js";
import { nameProject, nextProjectSortIndex } from "./project-order.js";
import type { WorkspaceState } from "./workspace-state.js";
import type { WorkspaceCommandResult } from "../contracts/workspace-result.js";
import type { ProjectsState } from "./state/projects.js";
import { ownFields, type SliceTransition, type Step } from "./workspace-reducer/slice.js";
import { folderMovedIn, navigationOf, projectOpenedIn } from "./workspace-reducer/thread-select.js";

/** What opening a folder answered with, which is the only thing that ever moves a project into one. */
export type ProjectEvent =
  | { type: "project.opened"; workspace: WorkspaceRecord; unlisted?: true }
  /** The folder a project was moved to, now open. The project keeps its id, so its threads move with it. */
  | { type: "project.registered"; projectId: string; workspace: WorkspaceRecord; name?: string | null }
  | { type: "project.register-failed"; projectId: string; message: string };

/** Opens a folder for a project that is already listed. One the user named rather than picked is only checked here. */
export type RegisterProjectEffect =
  | { type: "register-project"; projectId: string; root: string; name?: string | null }
  /** Asks the user where a project's folder is now. */
  | { type: "locate-project"; projectId: string };

/** Everything that touches only the sidebar's folders: which there are, what they are called, where they point. */
export type ProjectInput =
  | Extract<ProjectCommand, { type: "project.edit" | "project.locate" }>
  | Extract<ViewCommand, { type: "view.edit-project" }>
  | ProjectEvent;

/** The sidebar's folders as one input leaves them. Only the functions here make one. */
class ProjectsChange {
  private declare readonly owned: never;
  constructor(readonly view: ProjectsState) {}
}

export type ProjectsEdit = ProjectsChange;

export function projectsOf(state: ProjectsState): ProjectsEdit {
  return new ProjectsChange(ownFields<ProjectsState>(state, { projects: true, projectEdit: true }));
}

/**
 * A folder just opened, listed under the project it already is or a new one. A project that was moved
 * no longer goes by the id its folder makes, so its folder finds it. Opening a folder outright lists it;
 * opening it only to start a thread leaves a listed one listed.
 */
export function openedIn(edit: ProjectsEdit, workspace: WorkspaceRecord, unlisted?: true): { projects: ProjectsEdit; id: string } {
  const listed = edit.view.projects;
  const existing = listed.find((project) => project.id === legacyProjectId(workspace.root) || sameRoot(project.root, workspace.root));
  const id = existing?.id ?? legacyProjectId(workspace.root);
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
  const existing = listed.find((project) => project.id === legacyProjectId(root) || sameRoot(project.root, root));
  if (existing) return workspace ? openedIn(edit, workspace) : { projects: edit, id: existing.id };
  const id = legacyProjectId(root);
  const sortIndex = Math.max(0, ...listed.map((project) => project.sortIndex ?? 0)) + 1;
  const project: Project = { id, root, sortIndex, ...(workspace ? { workspaceId: workspace.id } : { missing: true }) };
  return { projects: new ProjectsChange({ ...edit.view, projects: [...listed, project] }), id };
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

    case "project.locate":
      return state.projects.some((project) => project.id === input.projectId) ? { effects: [{ type: "locate-project", projectId: input.projectId }] } : {};

    case "project.registered": {
      const project = state.projects.find((item) => item.id === input.projectId);
      if (!project) return { patch: { projectEdit: editorAfter(state, input.projectId, null) } };
      const { missing: _found, ...kept } = project;
      const moved = state.projects.map((item) => item.id === project.id ? { ...kept, root: input.workspace.root, workspaceId: input.workspace.id } : item);
      const followed = state.lastFolder && sameRoot(state.lastFolder, project.root);
      return {
        patch: { projects: nameProject(moved, project.id, input.name), projectEdit: editorAfter(state, project.id, null) },
        ...(followed ? { edits: [folderMovedIn(navigationOf(state), input.workspace.root)] } : {}),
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
