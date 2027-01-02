import type { AgentEngine } from "../domain/agent-engine.js";
import type { ComputerUsePermission, ComputerUsePermissions } from "../domain/computer-use.js";
import type { PlanUsage } from "../domain/plan-usage.js";
import type { PullRequestAnswer } from "../domain/pull-request.js";
import type { RunCommand } from "../contracts/ipc.js";
import type { RuntimeDesktop } from "../host/runtime-desktop.js";
import type { AutomationScheduler } from "./automation/automation-scheduler.mjs" with { "resolution-mode": "import" };
import type { EngineAccessHost } from "./agent/engine-services.mjs" with { "resolution-mode": "import" };
import type { TaskDatabaseService } from "./task-database-service.mjs" with { "resolution-mode": "import" };
import type { WorkspaceService } from "./workspace/workspace-service.mjs" with { "resolution-mode": "import" };
import type { WorktreeService } from "./workspace/worktrees.mjs" with { "resolution-mode": "import" };
import { attachmentName } from "../application/attachments.js";
import { attachmentType } from "../domain/attachment-name.js";
import { readAttachmentContext, savedAttachmentPath, writeAttachment } from "./attachment-store.js";
import { cliStatus, installCli, uninstallCli } from "./cli-install.js";
import type { ComputerReads } from "./computer-queries.js";
import type { DesktopEvents } from "./desktop-events.js";
import { messageThumbnail, phonePreview, phoneShot, preserveMessageImages } from "./message-image-store.js";
import type { RunBridge } from "./run-host.js";
import { readThreadFile, saveSentFile } from "./thread-files.js";
import { terminalDesktop } from "./terminal-host.js";
import { automationDesktop } from "./automation-desktop.js";

/** The services every host has, whether or not a window is drawn over them. */
export type ServiceDesktopHost = {
  events: DesktopEvents;
  reads: ComputerReads;
  runs: RunBridge;
  workspaces: () => WorkspaceService;
  worktrees: () => WorktreeService;
  taskDatabase: () => TaskDatabaseService;
  scheduler: () => AutomationScheduler;
  engineAccess: () => Promise<EngineAccessHost>;
  /** The roots the app keeps checkouts under, which a folder the user names may not be inside. */
  worktreesRoots: () => string[];
  /** Where an engine's sign-in page goes: the browser beside a window, the terminal behind a server. */
  openUrl: (url: string) => Promise<void>;
  /** The threads the update this launch installed cut off mid-turn, given once. */
  updateResumes: () => string[];
  computerUse: {
    permissions: () => Promise<ComputerUsePermissions>;
    enable: (permission: ComputerUsePermission) => Promise<ComputerUsePermissions>;
  };
};

function failed(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Folders, checkouts, and what Git and GitHub say about them. */
function workspaceDesktop(host: ServiceDesktopHost) {
  const { events } = host;
  async function resolved(workspaceId: string) {
    const resolution = await host.workspaces().resolve(workspaceId);
    if (resolution.status !== "available") throw new Error(`Workspace is unavailable (${resolution.reason}).`);
    return resolution.workspace.root;
  }
  return {
    directories: (prefix, computerId) => host.reads.read({ kind: "directories", prefix }, { computer: computerId }),
    registerProject: async (root, add) => {
      const { projectFolder } = await import("./project-folder.mjs");
      return (await host.workspaces().registerProject(await projectFolder(root, host.worktreesRoots(), add))).workspace;
    },
    moveProjectFolder: async (workspaceId, root) => {
      const { ownFolderPath } = await import("./project-folder.mjs");
      return host.workspaces().moveProject(workspaceId, ownFolderPath(root, host.worktreesRoots()));
    },
    checkProjectFolders: async (workspaceIds) => {
      /** One the registry has no record of says nothing about where it is. */
      await Promise.all(workspaceIds.map((id) => host.workspaces().resolve(id).catch(() => undefined)));
    },
    onProjectFolder: (listener) => events.on("workspace:project-folder", listener),
    onOpenProject: (listener) => events.on("workspace:open-project", listener),
    projectlessWorkspace: async () => (await host.workspaces().getProjectless()).workspace,
    commands: (workspaceId, engine) => host.reads.read({ kind: "commands", workspaceId, engine }, { workspace: workspaceId }),
    changedFiles: async (workspaceId, polled) => {
      try {
        const { changedFiles } = await import("./workspace/git-changes.mjs");
        return await changedFiles(workspaceId, host.workspaces(), polled);
      } catch (error) {
        return { status: "error", message: failed(error) };
      }
    },
    diffSummary: async (workspaceId, range, ignoreWhitespace) => {
      try {
        const { diffSummary } = await import("./workspace/git-diff.mjs");
        return await diffSummary(workspaceId, range, host.workspaces(), ignoreWhitespace === true);
      } catch (error) {
        return { status: "error", message: failed(error) };
      }
    },
    diffPatch: (workspaceId, range, filePath, previousPath, ignoreWhitespace) => host.reads.read(
      { kind: "diff-patch", workspaceId, range, path: filePath, ...(previousPath === undefined ? {} : { previousPath }), ignoreWhitespace: ignoreWhitespace === true },
      { workspace: workspaceId },
    ),
    branches: (workspaceId) => host.reads.read({ kind: "branches", workspaceId }, { workspace: workspaceId }),
    commits: (workspaceId, hashes) => host.reads.read({ kind: "commits", workspaceId, hashes }, { workspace: workspaceId }),
    pullRequest: async (workspaceId): Promise<PullRequestAnswer> => {
      try {
        const resolution = await host.workspaces().resolve(workspaceId);
        if (resolution.status !== "available") return { status: "none" };
        const { pullRequestFor } = await import("./workspace/github.mjs");
        return await pullRequestFor(resolution.workspace.root);
      } catch {
        return { status: "none" };
      }
    },
    checkoutBranch: async (workspaceId, branch) => {
      const { checkoutBranch } = await import("./workspace/git.mjs");
      await checkoutBranch(await resolved(workspaceId), branch);
    },
    createBranch: async (workspaceId, branch) => {
      const { createBranch } = await import("./workspace/git.mjs");
      await createBranch(await resolved(workspaceId), branch);
    },
    createWorktree: (request) => host.worktrees().create(request),
    listManagedWorktrees: (root) => host.worktrees().list(root),
    releaseWorktree: (request) => host.worktrees().release(request),
  } satisfies Partial<RuntimeDesktop>;
}

/** Files on disk, the engines, and storage. */
function storeDesktop(host: ServiceDesktopHost) {
  const { events } = host;
  return {
    cliStatus,
    installCli,
    uninstallCli,
    computerUsePermissions: () => host.computerUse.permissions(),
    enableComputerUse: (permission) => host.computerUse.enable(permission),
    planUsage: async (engine: AgentEngine): Promise<PlanUsage> => {
      try {
        const { engineServices } = await import("./engines.mjs");
        return await engineServices[engine].planUsage();
      } catch (cause) {
        return { status: "unavailable", message: failed(cause) };
      }
    },
    send: (command: RunCommand) => host.runs.submit(command),
    onAgentEvent: (listener) => events.on("run:event", listener),
    saveAttachment: async (data, original) => {
      if (original !== undefined && !savedAttachmentPath(original)) throw new Error("That image is not one this app is keeping.");
      const context = original === undefined ? null : await readAttachmentContext(original);
      return writeAttachment(data, context);
    },
    preserveMessageImages: (files, root, messageId) => preserveMessageImages(files, root, messageId),
    readMessageImage: async (file, root, messageId, preview, taskId) => {
      const read = await host.reads.read({ kind: "message-image", path: file, root, message: messageId, thumbnail: preview }, { thread: taskId });
      const { bytes, contentType } = preview ? phonePreview(read) : read;
      return { data: bytes.toString("base64"), contentType };
    },
    saveFile: (name, data) => saveSentFile(name, data),
    readSentImage: async (file, preview, taskId) => {
      const name = attachmentName(file);
      const contentType = attachmentType(name);
      if (!contentType) throw new Error("That image is not one this app is keeping.");
      const original = { bytes: await host.reads.read({ kind: "attachment", name }, { thread: taskId }), contentType };
      const { bytes, contentType: sent } = preview ? phonePreview(messageThumbnail(original)) : original;
      return { data: bytes.toString("base64"), contentType: sent };
    },
    phoneShot: async (picture, seen) => phoneShot(picture, seen),
    readFile: (roots, file, anywhere) => readThreadFile(roots, file, anywhere),
    suggestTaskTitle: async (text, attachments, engine, model) => {
      const images = attachments.map((item) => savedAttachmentPath(item)).filter((file): file is string => file !== null);
      if (!text.trim() && images.length === 0) return null;
      try {
        const { engineServices } = await import("./engines.mjs");
        return await engineServices[engine].suggestTitle(text, images, model);
      } catch {
        return null;
      }
    },
    engineStatus: async (refresh) => (await host.engineAccess()).read(refresh === true),
    signInEngine: async (engine) => (await host.engineAccess()).signIn(engine, host.openUrl),
    updateEngine: async (engine) => (await host.engineAccess()).update(engine),
    loadTaskStore: async () => {
      const data = await host.taskDatabase().loadSummaries();
      const resuming = host.updateResumes();
      return data && resuming.length ? { ...data, resumeAfterUpdate: resuming } : data;
    },
    loadThreadMessages: (taskId) => host.taskDatabase().loadThreadMessages(taskId),
    searchThreadMessages: (search, taskIds) => host.taskDatabase().searchThreadMessages(search, taskIds),
    persistTaskStore: (delta) => host.taskDatabase().persist(delta),
    loadSubagentActivity: (taskId, subagentId) => host.taskDatabase().subagentActivity(taskId, subagentId),
    loadSubagentMetadata: async (engine, subagentId, sessionId) => (await import("./engines.mjs")).engineServices[engine].subagentMetadata?.(subagentId, sessionId) ?? {},
    deleteSessions: async (engine, ids) => (await import("./engines.mjs")).engineServices[engine].deleteSessions(ids),
    savedSessions: async (engine) => {
      const [{ engineServices }, { sessionFolder }] = await Promise.all([import("./engines.mjs"), import("./project-folder.mjs")]);
      const sessions = await engineServices[engine].savedSessions?.() ?? [];
      const folders = new Map<string, ReturnType<typeof sessionFolder>>();
      return Promise.all(sessions.map(async ({ cwd, ...session }) => {
        if (!folders.has(cwd)) folders.set(cwd, sessionFolder(cwd, host.worktreesRoots()));
        const folder = await folders.get(cwd);
        return folder ? { ...session, folder } : session;
      }));
    },
    savedConversation: async (engine, id) => {
      const { engineServices } = await import("./engines.mjs");
      const messages = await engineServices[engine].savedConversation?.(id) ?? [];
      if (!messages.length) throw new Error("That session holds no messages.");
      return messages;
    },
    onThreadRequest: (listener) => events.on("thread:request", listener),
    answerThreadRequest: (response) => host.runs.answerThread(response),
  } satisfies Partial<RuntimeDesktop>;
}

/** What every host answers the runtime with, in the process that owns the services. */
export function serviceDesktop(host: ServiceDesktopHost) {
  return { ...workspaceDesktop(host), ...storeDesktop(host), ...terminalDesktop(host.events, host.reads), ...automationDesktop(host) };
}
