import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { repairWorktrees } from "./git.mjs";
import { folderIdentity, movedFolder } from "./moved-folder.mjs";
import {
  type ProjectFolder,
  type WorkspaceKind,
  type WorkspaceRecord,
  type WorkspaceResolution,
  UnknownWorkspaceError,
  WorkspaceRegistrationError,
} from "../../domain/workspace.js";

type RegistryFile = {
  version: 1;
  workspaces: WorkspaceRecord[];
  /** Which folder each project is, by workspace id, so one that was renamed is known again. */
  folders?: Record<string, string>;
};

export type WorkspaceServiceOptions = {
  registryPath: string;
  projectlessRoot: string;
  /** Carries over whatever else is kept by a project's path, before anything runs in its new place. */
  onProjectMoved?: (from: string, to: string) => Promise<void>;
  /**
   * Hears where a project's folder is whenever that changes, or that it is gone. Answers whether
   * anyone took it in, so what nobody heard is said again.
   */
  onProjectFolder?: (folder: ProjectFolder) => boolean;
};

export class WorkspaceService {
  private readonly registryPath: string;
  private readonly projectlessRoot: string;
  private readonly ready: Promise<void>;
  private registrationQueue = Promise.resolve();
  private registryWrites = Promise.resolve();
  private records = new Map<string, WorkspaceRecord>();
  private folders = new Map<string, string>();
  private readonly hooks: Pick<WorkspaceServiceOptions, "onProjectMoved" | "onProjectFolder">;
  /** What was last heard about each project's folder: where it is, or null for one that is gone. */
  private readonly told = new Map<string, string | null>();

  constructor(options: WorkspaceServiceOptions) {
    this.registryPath = options.registryPath;
    this.projectlessRoot = options.projectlessRoot;
    this.hooks = options;
    this.ready = this.load();
  }

  async registerProject(root: string) {
    return this.register("project", root);
  }

  async registerWorktree(root: string) {
    return this.register("worktree", root);
  }

  async getProjectless() {
    await this.ready;
    await mkdir(this.projectlessRoot, { recursive: true });
    return this.register("projectless", this.projectlessRoot);
  }

  /** Drops a worktree's registration once its directory is gone, so the registry never outgrows the disk. */
  async forgetWorktree(root: string) {
    await this.ready;
    const canonical = path.resolve(root);
    const doomed = [...this.records.values()].filter((record) => record.kind === "worktree" && record.root === canonical);
    if (!doomed.length) return;
    for (const record of doomed) this.records.delete(record.id);
    await this.writeRegistry();
  }

  /** A project whose folder was renamed or moved is followed to where it is now, under the same id. */
  async resolve(id: string): Promise<WorkspaceResolution> {
    await this.ready;
    const record = this.records.get(id);
    if (!record) throw new UnknownWorkspaceError(id);
    const resolution = await this.standing(record);
    if (record.kind !== "project") return resolution;
    if (resolution.status === "available") {
      await this.remember(record);
      this.tell(record, false);
      return resolution;
    }
    if (resolution.reason !== "missing" && resolution.reason !== "changed") return resolution;
    const found = await this.whereabouts(record, resolution.reason);
    if (found) return { status: "available", workspace: await this.follow(record, found) };
    if (resolution.reason === "missing") this.tell(record, true);
    return resolution;
  }

  /**
   * Moves a project's folder to `to`, or, when it was moved there already, takes that for where it is.
   * Its checkouts are told where their repository went.
   */
  async moveProject(id: string, to: string): Promise<WorkspaceRecord> {
    const { status, workspace } = await this.resolve(id);
    if (workspace.kind !== "project") throw new Error("Only a project's folder can be moved.");
    const record = this.records.get(id)!;
    const taken = await folderIdentity(to);
    if (status === "available") {
      if (workspace.root === to) return workspace;
      /** A disk that ignores case answers for the folder's own new name. */
      if (taken !== null ? taken !== await folderIdentity(workspace.root) : await stat(to).then(() => true, () => false)) throw new Error(`There is already something at ${to}.`);
      await mkdir(path.dirname(to), { recursive: true });
      try {
        await rename(workspace.root, to);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "EXDEV") throw new Error(`${to} is on another disk. Move the folder there first, then ask again.`);
        if (code === "EINVAL") throw new Error("A folder cannot be moved inside itself.");
        throw error;
      }
    } else if (taken === null) {
      throw new Error(`The project's folder is gone from ${workspace.root}, and there is no folder at ${to}.`);
    }
    this.folders.delete(id);
    return this.follow(record, await realpath(to));
  }

  /** Whether a workspace's folder is where it was. */
  private async standing(record: WorkspaceRecord): Promise<WorkspaceResolution> {
    try {
      const actualRoot = await realpath(record.root);
      if (actualRoot !== record.root) return { status: "unavailable", workspace: record, reason: "changed" };
      if (!(await stat(actualRoot)).isDirectory()) {
        return { status: "unavailable", workspace: record, reason: "not-directory" };
      }
      return { status: "available", workspace: record };
    } catch (error) {
      return { status: "unavailable", workspace: record, reason: unavailableReason(error) };
    }
  }

  /** Where a project's folder went, or null unless that is certain. A folder never identified is only followed through the link left in its place. */
  private async whereabouts(record: WorkspaceRecord, reason: "missing" | "changed"): Promise<string | null> {
    const identity = this.folders.get(record.id);
    if (reason === "changed") {
      const linked = await realpath(record.root).catch(() => null);
      const found = linked && await folderIdentity(linked);
      if (found && (identity === undefined || found === identity)) return linked;
    }
    if (identity === undefined) return null;
    const others = [...this.records.values()].filter((other) => other.kind === "project" && other.id !== record.id).map((other) => other.root);
    return movedFolder(record.root, identity, others);
  }

  private async follow(record: WorkspaceRecord, root: string): Promise<WorkspaceRecord> {
    const moved = { ...record, root };
    /** Two looks at once find the same place, and only the first has anything left to do. */
    if (this.records.get(record.id)?.root === root) return this.records.get(record.id)!;
    this.records.set(record.id, moved);
    await this.remember(moved, true);
    await repairWorktrees(root);
    await this.hooks.onProjectMoved?.(record.root, root);
    this.tell(moved, false);
    return moved;
  }

  /** Keeps which folder a project is, written down only when that is news. */
  private async remember(record: WorkspaceRecord, changed = false) {
    const identity = await folderIdentity(record.root);
    if (identity !== null && this.folders.get(record.id) !== identity) {
      this.folders.set(record.id, identity);
      changed = true;
    }
    /** What a failed write leaves unsaved is learned again the next time the project is looked at. */
    if (changed) await this.writeRegistry().catch(() => undefined);
  }

  private tell(record: WorkspaceRecord, missing: boolean) {
    const said = missing ? null : record.root;
    if (this.told.get(record.id) === said) return;
    if (this.hooks.onProjectFolder?.({ workspace: record, missing })) this.told.set(record.id, said);
  }

  private async register(kind: WorkspaceKind, root: string) {
    await this.ready;
    const canonicalRoot = await canonicalDirectory(root);
    const registration = this.registrationQueue.then(async () => {
      const existing = [...this.records.values()].find((record) => record.kind === kind && record.root === canonicalRoot);
      if (existing) return { status: "available" as const, workspace: existing };

      const identity = kind === "project" ? await folderIdentity(canonicalRoot) : null;
      const moved = identity === null ? undefined : [...this.records.values()].find((record) => record.kind === kind && this.folders.get(record.id) === identity);
      /** The folder is a project that was renamed, not a new one. Two paths to it at once are two mounts, and stay apart. */
      if (moved && (await this.standing(moved)).status === "unavailable") return { status: "available" as const, workspace: await this.follow(moved, canonicalRoot) };

      const record: WorkspaceRecord = { id: randomUUID(), kind, root: canonicalRoot };
      this.records.set(record.id, record);
      if (identity !== null) this.folders.set(record.id, identity);
      try {
        await this.writeRegistry();
      } catch (error) {
        this.records.delete(record.id);
        this.folders.delete(record.id);
        throw error;
      }
      return { status: "available" as const, workspace: record };
    });
    this.registrationQueue = registration.then(() => {}, () => {});
    return registration;
  }

  private async load() {
    let content: string;
    try {
      content = await readFile(this.registryPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      await preserveCorruptRegistry(this.registryPath, content);
      return;
    }
    if (!isRegistryFile(parsed)) {
      await preserveCorruptRegistry(this.registryPath, content);
      return;
    }
    for (const workspace of parsed.workspaces) this.records.set(workspace.id, workspace);
    for (const [id, folder] of Object.entries(parsed.folders ?? {})) if (this.records.has(id) && typeof folder === "string") this.folders.set(id, folder);
  }

  /** Writes one at a time, each with the records as they are when it starts, so the last write is the latest. */
  private writeRegistry() {
    const write = this.registryWrites.then(() => this.replaceRegistry());
    this.registryWrites = write.catch(() => undefined);
    return write;
  }

  private async replaceRegistry() {
    await mkdir(path.dirname(this.registryPath), { recursive: true });
    const registry: RegistryFile = { version: 1, workspaces: [...this.records.values()], ...(this.folders.size ? { folders: Object.fromEntries(this.folders) } : {}) };
    const temporaryPath = `${this.registryPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
      await rename(temporaryPath, this.registryPath);
    } catch (error) {
      try {
        await unlink(temporaryPath);
      } catch {
        // Best effort cleanup; preserve the original registry if replacement failed.
      }
      throw error;
    }
  }
}

function isRegistryFile(value: unknown): value is RegistryFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const registry = value as Record<string, unknown>;
  return registry.version === 1 && Array.isArray(registry.workspaces) && registry.workspaces.every(isWorkspaceRecord);
}

function isWorkspaceRecord(value: unknown): value is WorkspaceRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const workspace = value as Record<string, unknown>;
  return typeof workspace.id === "string" && workspace.id.length > 0 && typeof workspace.root === "string" && workspace.root.length > 0 && (workspace.kind === "project" || workspace.kind === "projectless" || workspace.kind === "worktree");
}

async function preserveCorruptRegistry(registryPath: string, content: string) {
  const preservedPath = `${registryPath}.corrupt.${randomUUID()}.json`;
  await writeFile(preservedPath, content, { encoding: "utf8", flag: "wx" });
}

async function canonicalDirectory(root: string) {
  try {
    const canonicalRoot = await realpath(root);
    if (!(await stat(canonicalRoot)).isDirectory()) {
      throw new WorkspaceRegistrationError(root, `Cannot register workspace (not-directory): ${root}`);
    }
    return canonicalRoot;
  } catch (error) {
    if (error instanceof WorkspaceRegistrationError) throw error;
    const reason = unavailableReason(error);
    throw new WorkspaceRegistrationError(root, `Cannot register workspace (${reason}): ${root}`);
  }
}

function unavailableReason(error: unknown): "missing" | "not-directory" | "inaccessible" | "changed" {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  return "inaccessible";
}

export { UnknownWorkspaceError } from "../../domain/workspace.js";
