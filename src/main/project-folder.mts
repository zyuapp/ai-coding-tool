import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { FolderToAdd } from "../contracts/project-port.js";
import { parseRepository } from "../domain/repository.js";
import { projectRootsAreOwn } from "./task-database.mjs";

/**
 * A folder the user typed rather than picked. Everything the picker guarantees has to be checked
 * here instead: that it is a directory, and that it is theirs rather than a checkout the app made.
 * One to clone into or to create is checked the same way before anything is written.
 */
export async function projectFolder(root: unknown, worktreesRoots: string[], add: FolderToAdd = {}) {
  if (typeof root !== "string" || !root.trim()) throw new Error("Name a folder to open.");
  const named = root.trim();
  const expanded = named === "~" || named.startsWith("~/") ? path.join(homedir(), named.slice(1)) : path.normalize(named);
  if (!path.isAbsolute(expanded)) throw new Error("Name the folder by its full path.");
  if (!projectRootsAreOwn([{ root: expanded }], worktreesRoots)) {
    throw new Error("That folder is a checkout this app made. Name the repository it was cut from.");
  }
  if (add.clone !== undefined) {
    const repository = parseRepository(add.clone);
    if ("error" in repository) throw new Error(repository.error);
    const { cloneRepository } = await import("./workspace/clone.mjs");
    await cloneRepository(repository, expanded);
  }
  let stats = await stat(expanded).catch(() => null);
  if (!stats && add.create) {
    await mkdir(expanded, { recursive: true });
    stats = await stat(expanded);
  }
  if (!stats) throw new Error(`There is no folder at ${expanded}.`);
  if (!stats.isDirectory()) throw new Error(`${expanded} is a file, not a folder.`);
  return expanded;
}
