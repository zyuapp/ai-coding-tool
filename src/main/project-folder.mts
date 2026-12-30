import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import type { FolderToAdd } from "../contracts/project-port.js";
import type { SavedSessionFolder } from "../domain/saved-session.js";
import { normalizeProjectRoot } from "../domain/project.js";
import { fromHome } from "./home-path.js";
import { parseRepository } from "../domain/repository.js";
import { projectRootsAreOwn } from "./task-database.mjs";

/** The full path of a folder named by hand, refused inside the checkouts the app made. */
export function ownFolderPath(root: unknown, worktreesRoots: string[]) {
  if (typeof root !== "string" || !root.trim()) throw new Error("Name a folder to open.");
  const expanded = normalizeProjectRoot(path.normalize(fromHome(root.trim())));
  if (!path.isAbsolute(expanded)) throw new Error("Name the folder by its full path.");
  if (!projectRootsAreOwn([{ root: expanded }], worktreesRoots)) {
    throw new Error("That folder is a checkout this app made. Name the repository it was cut from.");
  }
  return expanded;
}

/**
 * A folder the user typed rather than picked. Everything the picker guarantees has to be checked
 * here instead: that it is a directory, and that it is theirs rather than a checkout the app made.
 * One to clone into or to create is checked the same way before anything is written.
 */
export async function projectFolder(root: unknown, worktreesRoots: string[], add: FolderToAdd = {}) {
  const expanded = ownFolderPath(root, worktreesRoots);
  if (add.clone !== undefined) {
    const repository = parseRepository(add.clone);
    if ("error" in repository) throw new Error(repository.error);
    const { cloneRepository } = await import("./workspace/clone.mjs");
    await cloneRepository(repository, expanded);
  }
  let stats = await stat(expanded).catch(() => null);
  if (!stats && add.create) {
    await mkdir(expanded, { recursive: true });
    const { initRepository } = await import("./workspace/git.mjs");
    await initRepository(expanded);
    stats = await stat(expanded);
  }
  if (!stats) throw new Error(`There is no folder at ${expanded}.`);
  if (!stats.isDirectory()) throw new Error(`${expanded} is a file, not a folder.`);
  return expanded;
}

const isFolder = (root: string) => stat(root).then((stats) => stats.isDirectory(), () => false);

/**
 * The project a session held in `cwd` belongs to. A checkout Claude Code cut under its repository and
 * has since cleaned up leaves the repository; one this app made leaves none.
 */
export async function sessionFolder(cwd: string, worktreesRoots: string[]): Promise<SavedSessionFolder | undefined> {
  const root = path.normalize(cwd);
  if (!path.isAbsolute(root) || !projectRootsAreOwn([{ root }], worktreesRoots)) return undefined;
  if (await isFolder(root)) return { root };
  const repository = root.match(/^(.+)[\\/]\.claude[\\/]worktrees[\\/]/)?.[1];
  if (repository === undefined) return { root, missing: true };
  return await isFolder(repository) ? { root: repository } : { root: repository, missing: true };
}
