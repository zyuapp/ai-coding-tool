import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, readdir, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
  UnknownWorkspaceError,
  WorkspaceService,
} from "../../../src/main/workspace/workspace-service.mts";

async function setup() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-workspaces-"));
  return {
    directory,
    registryPath: path.join(directory, "state", "workspaces.json"),
    projectlessRoot: path.join(directory, "scratch"),
  };
}

test("registers canonical projects and reuses their opaque ID", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  const alias = path.join(directory, "project-alias");
  await mkdir(project);
  await symlink(project, alias);

  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const first = await service.registerProject(alias);
  const second = await service.registerProject(project);

  assert.equal(first.status, "available");
  assert.equal(second.status, "available");
  assert.equal(first.workspace.id, second.workspace.id);
  assert.equal(first.workspace.root, await realpath(project));
  assert.match(first.workspace.id, /^[0-9a-f-]{36}$/);
});

test("reloads the registry and resolves the same workspace after restart", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  await mkdir(project);

  const first = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = await first.registerProject(project);
  const second = new WorkspaceService({ registryPath, projectlessRoot });
  const resolved = await second.resolve(registered.workspace.id);

  assert.deepEqual(resolved, registered);
  assert.match(await readFile(registryPath, "utf8"), new RegExp(registered.workspace.id));
  assert.equal((await readdir(path.dirname(registryPath))).some((entry) => entry.endsWith(".tmp")), false);
});

test("serializes concurrent registrations without losing a workspace", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const firstProject = path.join(directory, "first");
  const secondProject = path.join(directory, "second");
  await Promise.all([mkdir(firstProject), mkdir(secondProject)]);
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = await Promise.all([service.registerProject(firstProject), service.registerProject(secondProject)]);
  const reloaded = new WorkspaceService({ registryPath, projectlessRoot });
  const resolved = await Promise.all(registered.map(({ workspace }) => reloaded.resolve(workspace.id)));
  assert.deepEqual(resolved, registered);
});

test("forgets a worktree while preserving another workspace kind at the same root", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const firstRoot = path.join(directory, "first-worktree");
  const secondRoot = path.join(directory, "second-worktree");
  await Promise.all([mkdir(firstRoot), mkdir(secondRoot)]);
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const project = await service.registerProject(firstRoot);
  const first = await service.registerWorktree(firstRoot);
  const second = await service.registerWorktree(secondRoot);
  await service.forgetWorktree(first.workspace.root);

  assert.deepEqual(await service.resolve(project.workspace.id), project, "a project at the same root is not a worktree registration");
  assert.deepEqual(await service.resolve(second.workspace.id), second);
  await assert.rejects(() => service.resolve(first.workspace.id), UnknownWorkspaceError);
});

test("concurrent forgets all reach the saved registry", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const roots = Array.from({ length: 8 }, (_, index) => path.join(directory, `worktree-${index}`));
  await Promise.all(roots.map((root) => mkdir(root)));
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = [];
  for (const root of roots) registered.push(await service.registerWorktree(root));
  await Promise.all(registered.map((item) => service.forgetWorktree(item.workspace.root)));

  const reloaded = new WorkspaceService({ registryPath, projectlessRoot });
  for (const item of registered) await assert.rejects(() => reloaded.resolve(item.workspace.id), UnknownWorkspaceError);
});

test("rolls back an in-memory registration when persistence fails", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  await mkdir(project);
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  await assert.rejects(() => service.resolve("probe"), UnknownWorkspaceError);
  await mkdir(registryPath, { recursive: true });
  await assert.rejects(() => service.registerProject(project));
  await rmdir(registryPath);
  const registered = await service.registerProject(project);
  const reloaded = new WorkspaceService({ registryPath, projectlessRoot });
  assert.deepEqual(await reloaded.resolve(registered.workspace.id), registered);
});

test("preserves a malformed registry and recovers with a new atomic registry", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  await mkdir(project);
  await mkdir(path.dirname(registryPath), { recursive: true });
  const malformed = "{not-json";
  await writeFile(registryPath, malformed, "utf8");

  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = await service.registerProject(project);
  const entries = await readdir(path.dirname(registryPath));
  const preserved = entries.filter((entry) => entry.startsWith("workspaces.json.corrupt.") && entry.endsWith(".json"));

  assert.equal(registered.status, "available");
  assert.ok(preserved.length >= 1);
  assert.equal(await readFile(path.join(path.dirname(registryPath), preserved[0]), "utf8"), malformed);
  assert.match(await readFile(registryPath, "utf8"), new RegExp(registered.workspace.id));
});

test("creates and reloads an explicit projectless workspace", async () => {
  const { registryPath, projectlessRoot } = await setup();
  const first = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = await first.getProjectless();
  const second = new WorkspaceService({ registryPath, projectlessRoot });
  const reloaded = await second.getProjectless();

  assert.equal(registered.status, "available");
  assert.equal(registered.workspace.kind, "projectless");
  assert.equal(registered.workspace.root, await realpath(projectlessRoot));
  assert.equal(reloaded.workspace.id, registered.workspace.id);
});

test("rejects unknown IDs and preserves missing roots as unavailable", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  await mkdir(project);
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const registered = await service.registerProject(project);
  await rm(project, { recursive: true });

  await assert.rejects(() => service.resolve("unknown-workspace"), UnknownWorkspaceError);
  const missing = await service.resolve(registered.workspace.id);
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "missing");
  assert.equal(missing.workspace.id, registered.workspace.id);
});

test("detects registered roots replaced by a symlink or regular file", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const linkedProject = path.join(directory, "linked-project");
  const replacement = path.join(directory, "replacement");
  const fileProject = path.join(directory, "file-project");
  await Promise.all([mkdir(linkedProject), mkdir(replacement), mkdir(fileProject)]);
  const service = new WorkspaceService({ registryPath, projectlessRoot });
  const linked = await service.registerProject(linkedProject);
  const file = await service.registerProject(fileProject);

  await rm(linkedProject, { recursive: true });
  await symlink(replacement, linkedProject);
  await rm(fileProject, { recursive: true });
  await writeFile(fileProject, "not a directory");

  const changed = await service.resolve(linked.workspace.id);
  const notDirectory = await service.resolve(file.workspace.id);
  assert.equal(changed.status, "unavailable");
  assert.equal(changed.reason, "changed");
  assert.equal(notDirectory.status, "unavailable");
  assert.equal(notDirectory.reason, "not-directory");
});

/** A service that keeps what it said about each project's folder. */
function listening(options: { registryPath: string; projectlessRoot: string }) {
  const heard: Array<[string, boolean]> = [];
  const moved: Array<[string, string]> = [];
  const service = new WorkspaceService({
    ...options,
    onProjectFolder: ({ workspace, missing }) => { heard.push([workspace.root, missing]); return true; },
    onProjectMoved: async (from, to) => { moved.push([from, to]); },
  });
  return { service, heard, moved };
}

test("a project renamed outside the app keeps its id, before and after a restart, wherever the rename was", async () => {
  const options = await setup();
  const directory = await realpath(options.directory);
  const project = path.join(directory, "code", "x-ai-news");
  await mkdir(project, { recursive: true });
  const { service, heard, moved } = listening(options);
  const { workspace } = await service.registerProject(project);
  await service.resolve(workspace.id);

  const renamed = path.join(directory, "code", "oh-no-ai-news");
  await rename(project, renamed);
  assert.deepEqual(await service.resolve(workspace.id), { status: "available", workspace: { ...workspace, root: renamed } });
  assert.deepEqual(moved, [[project, renamed]]);
  assert.deepEqual(heard.at(-1), [renamed, false]);

  await rename(path.join(directory, "code"), path.join(directory, "work"));
  const restarted = listening(options);
  assert.equal((await restarted.service.resolve(workspace.id)).workspace.root, path.join(directory, "work", "oh-no-ai-news"), "a folder above it was renamed while the app was closed");
});

test("opening a renamed project's folder finds the project, and a copy or a folder made in its place is another one", async () => {
  const options = await setup();
  const directory = await realpath(options.directory);
  const project = path.join(directory, "app");
  await mkdir(project);
  const { service, heard } = listening(options);
  const { workspace } = await service.registerProject(project);
  await rename(project, path.join(directory, "renamed"));
  assert.equal((await service.registerProject(path.join(directory, "renamed"))).workspace.id, workspace.id);
  await mkdir(project);
  assert.notEqual((await service.registerProject(project)).workspace.id, workspace.id);

  await cp(path.join(directory, "renamed"), path.join(directory, "copy"), { recursive: true });
  await rm(path.join(directory, "renamed"), { recursive: true });
  assert.equal((await service.resolve(workspace.id)).status, "unavailable", "a copy is never guessed to be the project");
  assert.deepEqual(heard.at(-1), [path.join(directory, "renamed"), true]);
});

test("moving a project's folder takes its worktrees along, follows one already moved, and never lands on something", async () => {
  const options = await setup();
  const directory = await realpath(options.directory);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  const project = path.join(directory, "app"), checkout = path.join(directory, "checkout");
  await mkdir(project);
  git(project, "init", "-q");
  git(project, "commit", "-q", "--allow-empty", "-m", "first");
  git(project, "worktree", "add", "-q", checkout);
  await mkdir(path.join(directory, "taken"));
  const service = new WorkspaceService(options);
  const { workspace } = await service.registerProject(project);

  await assert.rejects(service.moveProject(workspace.id, path.join(directory, "taken")), /already something/);
  await assert.rejects(service.moveProject(workspace.id, path.join(project, "inside")), /inside itself/);
  const landed = await service.moveProject(workspace.id, path.join(directory, "new", "home"));
  assert.deepEqual(landed, { ...workspace, root: path.join(directory, "new", "home") });
  assert.equal(git(checkout, "status", "--porcelain"), "", "its checkout still knows its repository");

  await rename(landed.root, path.join(directory, "by-hand"));
  assert.equal((await service.moveProject(workspace.id, path.join(directory, "by-hand"))).root, path.join(directory, "by-hand"));
});

test("preserves valid JSON with an invalid registry shape before recovery", async () => {
  const { directory, registryPath, projectlessRoot } = await setup();
  const project = path.join(directory, "project");
  await mkdir(project);
  await mkdir(path.dirname(registryPath), { recursive: true });
  const malformed = JSON.stringify({ version: 1, workspaces: [{ id: "bad", root: "", kind: "project" }] });
  await writeFile(registryPath, malformed);

  const registered = await new WorkspaceService({ registryPath, projectlessRoot }).registerProject(project);
  const entries = await readdir(path.dirname(registryPath));
  const preserved = entries.find((entry) => entry.startsWith("workspaces.json.corrupt."));

  assert.equal(registered.status, "available");
  assert.ok(preserved);
  assert.equal(await readFile(path.join(path.dirname(registryPath), preserved), "utf8"), malformed);
});
