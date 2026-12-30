import { z } from "zod";
import { MAX_ID_LENGTH, MAX_PROMPT_LENGTH, MAX_SEARCH_TEXT, MAX_THREAD_WAIT_MS } from "../../contracts/ipc.js";
import type { ComputerProjects, ExternalCommand, ProjectSummary, ThreadCommandResult, ThreadListQuery, ThreadSummary, ThreadTranscript, ThreadWaitResult } from "../../contracts/threads.js";
import type { RunOperation } from "../../contracts/ipc.js";
import { AGENT_EFFORTS, AGENT_ENGINES, BUILT_IN_MODELS, isModelId, modelsFor, type AgentEngine, type AgentModel } from "../../domain/agent-engine.js";
import type { AgentEffort } from "../../domain/run.js";
import { awayStatus } from "../../domain/computers.js";
import { MAX_PATH_LENGTH } from "../../contracts/phone-commands.js";
import { parseRepository } from "../../domain/repository.js";
import { THREAD_ROLES, type ThreadRole } from "../../domain/thread-role.js";
import { DELIVERIES, MAX_BRIEF_FIELD, MAX_PROPOSAL_COMPUTER, MAX_PROPOSAL_PROJECT, MAX_PROPOSAL_TITLE, leadsThreads, type CoordinationRole, type Delivery } from "../../domain/coordination.js";
import { bindTools, defineTool, type ToolDefinition } from "./tool-definition.mjs";
import type { BriefDialect, ToolServer } from "./tool-server.mjs";

export const THREAD_SERVER_NAME = "aicodingtool-threads";

/** The window's workspace, reachable from the run: reads are projections, writes are commands. */
export type ThreadBridge = {
  list(query: ThreadListQuery): Promise<ThreadSummary[]>;
  read(threadId: string, limit?: number, computer?: string): Promise<ThreadTranscript>;
  projects(computer?: string): Promise<ComputerProjects[]>;
  wait(threadId: string, timeoutMs: number): Promise<ThreadWaitResult>;
  /** `computer` names the paired computer a new thread starts on or a folder is added on; a named thread is acted on wherever it is. */
  command(command: ExternalCommand, computer?: string, noProject?: true): Promise<ThreadCommandResult>;
};

/** The workspace bridge with the clock idle times are measured against. */
type ThreadToolContext = { bridge: ThreadBridge; now: () => number };

const MINUTE = 60_000;
const DEFAULT_WAIT_MS = 5 * MINUTE;

/**
 * Every field is held to the limit the window reads it under, so one it would refuse is refused here,
 * on its own field, rather than unnamed where the window reads the request.
 */
const threadIdField = z.string().min(1).max(MAX_ID_LENGTH).describe("The thread's known ID, an unambiguous prefix of it, or its exact title, on this computer or a paired one. Use list_threads only if you need to discover the target.");

const projectField = z.string().min(1).max(MAX_PROPOSAL_PROJECT).optional().describe(
  "\"current\" (the default) for the project this thread belongs to, \"all\" for every project, or a project named by its folder name or its path.",
);

const builtIn = AGENT_ENGINES.flatMap((engine) => modelsFor(BUILT_IN_MODELS, engine).map((model) => ({ engine, model: model.id, label: model.label })));
const modelIds = [...new Set(builtIn.map(({ model }) => model))];
/** An id with the name the picker gives it, where that name is not the id itself, so a caller told "sol" knows which id it is. */
const namedId = (id: AgentModel) => {
  const label = builtIn.find(({ model }) => model === id)?.label;
  return label && label.toLowerCase() !== id ? `${id} (${label})` : id;
};
/**
 * Models an engine names for itself are only known to the window, which refuses one no engine
 * offers, so any well-formed id is taken here and the built-in ones are named to the caller.
 */
/** A name said with spaces, as "GLM 5.3 Flash", is taken hyphenated, which the window reads as the same name. */
const modelFieldOf = (omitted: string) => z.string().trim().max(256).transform((name) => name.replace(/\s+/g, "-"))
  .refine(isModelId, "Not a model this thread can start on.").optional().describe(
    `Model for the new thread: one of ${modelIds.map(namedId).join(", ")}; an engine (${AGENT_ENGINES.join(", ")}) for that engine's default model; or any other model in the app's model picker. Name a model by its id or by the name the picker shows; a name several providers offer resolves to the one the user pinned. Omit to ${omitted}`,
  );
const modelField = modelFieldOf("inherit the calling thread's model.");
const engineField = z.enum(AGENT_ENGINES as [AgentEngine, ...AgentEngine[]]).optional().describe("The engine to run model on, needed only when more than one engine offers it.");
const roleIds = THREAD_ROLES.map((option) => option.role);
const roleField = z.enum(roleIds as [ThreadRole, ...ThreadRole[]]).optional().describe(
  "The part the new thread plays beside the others: coordinator, implementer, reviewer, or researcher. Set reviewer for review threads; a reviewer starts on Auto, or on Bypass where its engine has no Auto, and stays in Threads unless it needs the user's approval.",
);
const effortFieldOf = (omitted: string) => z.enum(AGENT_EFFORTS as [AgentEffort, ...AgentEffort[]]).optional().describe(
  `Effort for the new thread. Omit to ${omitted}`,
);
const effortField = effortFieldOf("inherit the calling thread's effort when the selected model supports it, otherwise use that engine's default.");

const computerField = z.string().trim().max(MAX_PROPOSAL_COMPUTER).optional().describe('A paired computer to start it on, named by its name or ID, or "this" (the default). There it starts in the project checkout unless worktree or worktreeId says otherwise.');
const ledComputerField = z.string().trim().max(MAX_PROPOSAL_COMPUTER).optional().describe("A paired computer to run it on, named by its name or ID, in a project there.");
const memberComputerField = z.string().trim().max(MAX_PROPOSAL_COMPUTER).optional().describe("A paired computer to run it on, named by its name or ID, in a project there. A thread whose coordinator is on another computer starts its threads on this one.");

/**
 * What a start takes beyond the computer it runs on. An optional field sent blank says the same as
 * one left out, so it is trimmed to nothing and dropped here, and every field is held to the limit the
 * window reads it under, so one too long is refused here on its own field, never refused unnamed where
 * the window reads the start, along with every other suggestion in the call.
 */
const NEW_THREAD_INPUT = {
  /** A blank prompt is refused here, on its own field, since it would start nothing. */
  prompt: z.string().trim().min(1).max(MAX_PROMPT_LENGTH).describe("The first message of the new thread. It has none of this conversation's context, so say everything it needs."),
  title: z.string().trim().min(1).max(MAX_PROPOSAL_TITLE).optional().describe("A few words naming what the new thread does, shown wherever it is listed. Omit to have it named from its prompt."),
  project: z.string().trim().max(MAX_PROPOSAL_PROJECT).optional().describe("Which project to start it in: its folder name, its path, or its id. Defaults to this thread's project, or on a paired computer the project there at the same path or with the same folder name. list_projects lists them, and add_project adds one."),
  worktree: z.boolean().optional().describe("Run the new thread in its own new git worktree, detached at whatever the project has checked out, so its edits never touch this thread's checkout. Only when the user, or the project's instructions, asked for a worktree. Name files in its prompt relative to the project, never by this checkout's absolute path, which would send it back here."),
  worktreeId: z.string().trim().max(MAX_ID_LENGTH).optional().describe("Start the thread in another worktree that already exists, as list_threads reports it, on the computer it starts on. Omit both worktree fields to share this thread's checkout. Takes precedence over worktree."),
  model: modelField,
  engine: engineField,
  effort: effortField,
  role: roleField,
  intent: z.string().trim().max(MAX_BRIEF_FIELD).optional().describe("Part of the brief a coordinator must give: the user's own words for this piece of work."),
  doneWhen: z.string().trim().max(MAX_BRIEF_FIELD).optional().describe("Part of the brief a coordinator must give: what finished looks like, checkably."),
  delivers: z.enum(DELIVERIES.map((delivery) => delivery.id) as [Delivery, ...Delivery[]]).optional().describe("Part of the brief a coordinator must give: pull-request, commit, or report (knowledge only, no code changes)."),
};

const noProjectField = z.boolean().optional().describe("Start the thread with no project, in the app's own scratch folder on the computer it runs on. Only this does: a start on a paired computer where no project matches is refused, never started without one. Leave out project, worktree and worktreeId with it.");

const START_INPUT = { ...NEW_THREAD_INPUT, computer: computerField, noProject: noProjectField };

/** What a start for a thread that will work under a coordinator takes: it runs, unless it names otherwise, on what the coordinator's threads run on. */
function ledStartInput(whose: string) {
  return {
    ...NEW_THREAD_INPUT,
    model: modelFieldOf(`run it on the model ${whose} threads run on.`),
    effort: effortFieldOf(`run it at the effort ${whose} threads run at, or the nearest one the selected model takes.`),
  };
}

/** What a coordinator's start_thread takes, and so each thread it suggests. */
export const COORDINATOR_START_INPUT = { ...ledStartInput("this coordinator's"), computer: ledComputerField };

type NewThreadArgs = {
  title?: string | undefined;
  intent?: string | undefined;
  doneWhen?: string | undefined;
  delivers?: Delivery | undefined;
  project?: string | undefined;
  worktree?: boolean | undefined;
  worktreeId?: string | undefined;
  model?: AgentModel | undefined;
  engine?: AgentEngine | undefined;
  effort?: AgentEffort | undefined;
  role?: ThreadRole | undefined;
};

/** What a start's arguments ask of the new thread beyond its prompt. A brief counts only once it is whole. */
export function newThreadFields(args: NewThreadArgs) {
  const { intent, doneWhen, delivers } = args;
  return {
    ...(intent && doneWhen && delivers ? { brief: { intent, doneWhen, delivers } } : {}),
    ...(args.title ? { title: args.title } : {}),
    ...(args.project ? { project: args.project } : {}),
    ...(args.worktreeId ? { worktreeId: args.worktreeId } : args.worktree ? { worktree: true } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.engine ? { engine: args.engine } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.role ? { role: args.role } : {}),
  };
}

function elapsed(ms: number) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}` : `${Math.floor(hours / 24)}d`;
}

function describe(thread: ThreadSummary, at: number) {
  const parts = [
    `${thread.title} [${thread.id}]`,
    ...(thread.role ? [`role ${thread.role}`] : []),
    ...(thread.computer ? [`computer ${thread.computer.name} [${thread.computer.id}]${thread.computer.offline ? " (offline, cached)" : ""}`] : []),
    thread.worktreeRoot ?? thread.projectRoot ?? "no project",
    ...(thread.worktreeId ? [`worktree ${thread.worktreeId}`] : []),
    thread.status,
    ...(thread.pausedUntil === undefined ? [] : [`paused by its usage limit until ${new Date(thread.pausedUntil).toISOString()}`]),
    `${thread.messageCount} messages`,
    ...(thread.attachmentCount ? [`${thread.attachmentCount} with images`] : []),
    `idle ${elapsed(Math.max(0, at - thread.lastActivityAt))}`,
    ...(thread.pinned ? ["pinned"] : []),
    ...(thread.archived ? ["archived"] : []),
  ];
  return parts.join(" · ");
}

function transcriptText(transcript: ThreadTranscript, at: number) {
  const lines = [
    describe(transcript.thread, at),
    ...(transcript.omitted ? [`(${transcript.omitted} earlier messages not shown)`] : []),
    "",
    ...transcript.messages.map((message) => `[${message.kind}${message.origin ? ` · ${message.origin}` : ""}] ${message.text}`),
  ];
  return lines.join("\n");
}

function describeProject({ id, name, root }: ProjectSummary) {
  return `${name} · ${root} [${id}]`;
}

function describeComputer({ id, name, status, projects }: ComputerProjects) {
  const heading = `${name} ${id === undefined ? "(this computer)" : `[${id}]`} · ${status === "connected" ? "online" : `${awayStatus(status)}${projects ? ", as last seen" : ""}`}`;
  if (!projects) return `${heading} · projects not known yet`;
  if (!projects.length) return `${heading} · no projects`;
  return [heading, ...projects.map((project) => `- ${describeProject(project)}`)].join("\n");
}

async function report(work: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await work() }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Thread error: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
  }
}

const THREAD_TOOLS: readonly ToolDefinition<ThreadToolContext>[] = [
  defineTool({
    name: "list_threads",
    description: "List the other AICodingTool threads, newest activity first. Set computer to \"all\" to include paired computers. Use when the user asks what else is going on, points at recent or related work, or describes threads by age rather than by name.",
    input: {
      computer: z.string().min(1).max(MAX_PROPOSAL_COMPUTER).optional().describe('"this" (the default), "all" paired computers and this one, or a paired computer named by its name or ID. With "all" or a paired computer selected, project defaults to "all". Remote rows include their computer and whether it is offline.'),
      project: projectField,
      archived: z.boolean().optional().describe("List archived threads instead of active ones."),
      idleMinutes: z.number().nonnegative().optional().describe("Only threads that have done nothing for at least this many minutes."),
      search: z.string().min(1).max(MAX_SEARCH_TEXT).optional().describe("Only threads whose title or messages contain this text."),
      hasImages: z.boolean().optional().describe("Only threads where a message carries an image."),
      limit: z.number().nonnegative().optional().describe("How many threads to return. Defaults to 20."),
    },
    readOnly: true,
    run: ({ bridge, now }, args) => report(async () => {
      const at = now();
      const threads = await bridge.list({
        ...(args.computer === undefined ? {} : { computer: args.computer }),
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(args.archived === undefined ? {} : { archived: args.archived }),
        ...(args.idleMinutes === undefined ? {} : { idleForMs: args.idleMinutes * MINUTE }),
        ...(args.search === undefined ? {} : { search: args.search }),
        ...(args.hasImages === undefined ? {} : { attachments: args.hasImages }),
        limit: args.limit ?? 20,
      });
      return threads.length ? threads.map((thread) => describe(thread, at)).join("\n") : "No thread matches.";
    }),
  }),
  defineTool({
    name: "list_projects",
    description: "List this computer and every paired one, whether each is online, and the projects each holds, including a computer with none. Use it to choose a computer or project for start_thread, or before add_project.",
    input: {
      computer: z.string().trim().max(MAX_PROPOSAL_COMPUTER).optional().describe('"all" (the default), "this", or a paired computer named by its name or ID.'),
    },
    readOnly: true,
    run: ({ bridge }, args) => report(async () => (await bridge.projects(args.computer || undefined)).map(describeComputer).join("\n\n")),
  }),
  defineTool({
    name: "add_project",
    description: "Add a project to this computer or a paired one: a folder already there, a new repository made there, or a Git repository cloned there first. To work in it from this thread, call move_to_project next. Returns what start_thread takes to start a thread in it. Nothing the user has on screen changes. A clone uses that computer's own Git sign-in, never goes into a folder that holds anything, and can take minutes; if its answer is lost, check list_projects before trying again. Pairing a computer is the user's to do, in Settings.",
    input: {
      computer: z.string().trim().max(MAX_PROPOSAL_COMPUTER).optional().describe('The computer to add it on: "this" (the default), or a paired computer named by its name or ID.'),
      folder: z.string().trim().max(MAX_PATH_LENGTH).optional().describe("The folder's full path on that computer, or one starting with ~/. With repository, where to clone it, which must be a new or empty folder; omit it to clone into ~/ under the repository's name."),
      repository: z.string().trim().max(MAX_PATH_LENGTH).optional().describe("A Git repository to clone: owner/name on GitHub, or its https:// or ssh address, with no password or token in it."),
      create: z.boolean().optional().describe("Make the folder, as a new Git repository, when it does not exist. Without it a missing folder is refused. A clone always makes its own."),
    },
    readOnly: false,
    run: ({ bridge }, args) => report(async () => {
      const repository = args.repository ? parseRepository(args.repository) : null;
      if (repository && "error" in repository) throw new Error(repository.error);
      const root = args.folder || (repository ? `~/${repository.name}` : "");
      if (!root) throw new Error("Name a folder to add, or a repository to clone.");
      const computer = args.computer || undefined;
      const { project, notice } = await bridge.command({ type: "project.add", root, ...(repository ? { clone: repository.url } : args.create ? { create: true } : {}) }, computer);
      if (!project) return notice ?? "The project was not added.";
      return `Added ${describeProject(project)}. To start a thread in it, call start_thread with project "${project.root}"${computer && computer !== "this" ? ` and computer "${computer}"` : ""}.`;
    }),
  }),
  defineTool({
    name: "read_thread",
    description: "Read another thread's transcript, including threads on paired computers. Use a known ID directly, including one supplied in app context or an aicodingtool://thread/<id> link. The app resolves its computer automatically. Use list_threads first only when the target is unknown.",
    input: {
      threadId: threadIdField,
      computer: z.string().min(1).max(MAX_PROPOSAL_COMPUTER).optional().describe('Optional computer name or ID, or "this" for local threads. Omit to resolve the thread across this computer and paired computers. Use to disambiguate matching threads.'),
      limit: z.number().nonnegative().optional().describe("How many of the newest messages to read. Defaults to 30."),
    },
    readOnly: true,
    run: ({ bridge, now }, args) => report(async () => transcriptText(await bridge.read(args.threadId, args.limit, args.computer), now())),
  }),
  defineTool({
    name: "wait_for_thread",
    description: "Wait until a thread stops working and report what it last said. Use after start_thread or message_thread when the user is waiting on that work; polling read_thread instead just burns turns. A wait that runs out says so, and calling it again keeps waiting.",
    input: {
      threadId: threadIdField,
      timeoutSeconds: z.number().optional().describe("How long to wait before reporting back regardless. Defaults to 300, and cannot exceed 900."),
    },
    readOnly: true,
    run: ({ bridge, now }, args) => report(async () => {
      const timeoutMs = Math.min(args.timeoutSeconds === undefined ? DEFAULT_WAIT_MS : Math.max(0, args.timeoutSeconds) * 1_000, MAX_THREAD_WAIT_MS);
      const { thread, timedOut, reply } = await bridge.wait(args.threadId, timeoutMs);
      const heading = timedOut ? `Still working after ${Math.round(timeoutMs / 1_000)}s` : "Finished";
      return [`${heading}: ${describe(thread, now())}`, ...(reply ? ["", reply] : [])].join("\n");
    }),
  }),
  defineTool({
    name: "start_thread",
    description: "Start a new AICodingTool thread on its own prompt and run it. Use when the user asks for separate pieces of work to run side by side, one thread per piece. The new thread runs with its coordinator's permission policy when it works under a coordinator on this computer, otherwise with the one the app is set to on the computer it runs on, except a reviewer, which starts on Auto, or on Bypass where its engine has no Auto; write a prompt that stands on its own. It starts in this thread's checkout, worktree included. Pass worktree only when the user, or the project's instructions, asked for a worktree.",
    input: START_INPUT,
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread, notice } = await bridge.command({ type: "task.send", text: args.prompt, ...newThreadFields(args) }, args.computer || undefined, args.noProject || undefined);
      return thread ? `Started ${describe(thread, now())}` : notice ?? "The thread did not start.";
    }),
  }),
  defineTool({
    name: "message_thread",
    description: "Send a message to another thread, on this computer or a paired one. A thread that is working reads it in the run already going, and an idle one starts a run on it. To learn where a thread stands, read it with read_thread instead.",
    input: {
      threadId: threadIdField,
      /** A blank message is refused here rather than answered as sent, since nothing would reach the thread. */
      text: z.string().trim().min(1).max(MAX_PROMPT_LENGTH).describe("The message to send."),
    },
    readOnly: false,
    /** A message from another thread is meant for the work in hand, so it joins the run rather than waiting behind it as a run of its own. */
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "task.send", taskId: args.threadId, text: args.text, steer: true });
      return thread ? `Sent to ${describe(thread, now())}` : "The message was not delivered.";
    }),
  }),
  defineTool({
    name: "set_thread_role",
    description: "Give a thread its part beside the others, or take it off. The role shows on the thread's row and in list_threads. A coordinator does quick work itself, delegates the rest to threads it starts, and keeps its role until the user changes it; the other roles change nothing about what the thread may do.",
    input: {
      threadId: threadIdField,
      role: z.enum(roleIds as [ThreadRole, ...ThreadRole[]]).nullable().describe("coordinator, implementer, reviewer, or researcher. null takes the role off."),
    },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "task.set-role", taskId: args.threadId, role: args.role });
      return thread ? `${args.role ? "Set the role of" : "Took the role off"} ${describe(thread, now())}` : "The thread's role was not changed.";
    }),
  }),
  defineTool({
    name: "archive_thread",
    description: "Archive a thread, which also cancels a run it still has going and retires its automation. Archived threads stay recoverable for five days. This throws away work in progress, so only archive when the user asked for it.",
    input: { threadId: threadIdField },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "task.archive", taskId: args.threadId });
      return thread ? `Archived ${describe(thread, now())}` : "The thread was not archived.";
    }),
  }),
  defineTool({
    name: "dismiss_thread",
    description: "Dismiss a thread, taking it out of Priority as the sidebar's Dismiss does. Use when the user asks to dismiss a thread, such as this one once its last step is done. Dismissing this thread while it runs takes effect when this turn finishes; a turn that fails still surfaces.",
    input: {
      threadId: z.string().min(1).max(MAX_ID_LENGTH).optional().describe("The thread's ID, an unambiguous prefix of it, or its exact title. Omit to dismiss this thread."),
    },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "task.dismiss", ...(args.threadId ? { taskId: args.threadId } : {}) });
      return thread ? `Dismissed ${describe(thread, now())}` : "The thread was not dismissed.";
    }),
  }),
  defineTool({
    name: "pin_thread",
    description: "Pin a thread to the top of the sidebar, where it stays whatever its runs do, or unpin it. list_threads marks pinned threads. Only pin or unpin when the user asked for it.",
    input: {
      threadId: z.string().min(1).max(MAX_ID_LENGTH).optional().describe("The thread's ID, an unambiguous prefix of it, or its exact title. Omit for this thread."),
      pinned: z.boolean().describe("true pins the thread, false unpins it."),
    },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "task.set-pinned", ...(args.threadId ? { taskId: args.threadId } : {}), pinned: args.pinned });
      return thread ? `${args.pinned ? "Pinned" : "Unpinned"} ${describe(thread, now())}` : "The thread's pin was not changed.";
    }),
  }),
  defineTool({
    name: "move_to_worktree",
    description: "Move a thread into a new worktree, one the project already has, or back to the project checkout, as the thread menu's Move to worktree does. This is how a thread works in a worktree: use it whenever the user asks for one, never git worktree, so the app knows where the thread works. File changes already made stay in the old checkout. Moving this thread waits for this turn to end, and its next turn starts in the new checkout, on its own when you pass then. Another thread must not be running.",
    input: {
      threadId: z.string().max(MAX_ID_LENGTH).nullable().optional().describe("The thread to move: its ID, an unambiguous prefix of it, or its exact title. Omit or null to move this thread."),
      worktreeId: z.string().max(MAX_ID_LENGTH).nullable().describe('"new" for a new worktree, the ID of one list_threads reports, or null for the project checkout.'),
      then: z.string().trim().max(MAX_PROMPT_LENGTH).nullable().describe("When moving this thread, whatever else the user asked for along with the move, written as instructions to yourself. This thread's next turn starts in the new checkout on its own with it. null when the move is all the user asked for, or when moving another thread."),
    },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread, notice } = await bridge.command({
        type: "task.move-worktree",
        ...(args.threadId ? { taskId: args.threadId } : {}),
        destination: args.worktreeId === "new" ? { kind: "new" } : args.worktreeId ? { kind: "worktree", id: args.worktreeId } : { kind: "local" },
        ...(args.then ? { then: args.then } : {}),
      });
      if (notice) return notice;
      return thread ? `Moved ${describe(thread, now())}` : "The thread was not moved.";
    }),
  }),
  defineTool({
    name: "move_to_project",
    description: "Move a thread into a project on its own computer, keeping its conversation. This is how a thread with no project comes to work in one: add the project first with add_project when the app does not have it, with create for a new repository. Files already made stay where they are, so copy over any the project needs. Moving this thread waits for this turn to end, and its next turn starts in the project, on its own when you pass then. Another thread must not be running.",
    input: {
      project: z.string().trim().min(1).max(MAX_PATH_LENGTH).describe("The project: its folder name, its path, or its id, as list_projects reports it."),
      threadId: z.string().max(MAX_ID_LENGTH).nullable().optional().describe("The thread to move: its ID, an unambiguous prefix of it, or its exact title. Omit or null to move this thread."),
      then: z.string().trim().max(MAX_PROMPT_LENGTH).nullable().describe("When moving this thread, whatever is left of what the user asked for, written as instructions to yourself. This thread's next turn starts in the project on its own with it. null when the move is all the user asked for, or when moving another thread."),
    },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread, notice } = await bridge.command({
        type: "task.move-project",
        project: args.project,
        ...(args.threadId ? { taskId: args.threadId } : {}),
        ...(args.then ? { then: args.then } : {}),
      });
      if (notice) return notice;
      return thread ? `Moved ${describe(thread, now())}` : "The thread was not moved.";
    }),
  }),
  defineTool({
    name: "move_project_folder",
    description: "Rename or move a project's folder on this computer's disk. Its threads, their history, its worktrees and its automations go with it. Use it whenever the user asks to rename or move a project's folder, rather than moving the folder yourself. When it was moved already, name where it is now. The folder of the project this thread works in moves once this turn ends, and the next turn starts there, on its own when you pass then. Refused while other threads are working in the project.",
    input: {
      project: z.string().trim().min(1).max(MAX_PATH_LENGTH).describe("The project: its folder name, its path, or its id, as list_projects reports it."),
      folder: z.string().trim().min(1).max(MAX_PATH_LENGTH).describe("The folder's new full path, or one starting with ~/. To rename it, the same path with the new name at the end."),
      then: z.string().trim().max(MAX_PROMPT_LENGTH).nullable().describe("When it is the project this thread works in, whatever is left to do once the folder has moved, such as names inside it that still say the old one, written as instructions to yourself. Otherwise null."),
    },
    readOnly: false,
    run: ({ bridge }, args) => report(async () => {
      const { project, notice } = await bridge.command({ type: "project.move-folder", projectId: args.project, root: args.folder, ...(args.then ? { then: args.then } : {}) });
      return notice ?? (project ? `Moved ${describeProject(project)}.` : "The folder was not moved.");
    }),
  }),
  defineTool({
    name: "delete_worktree",
    description: "Delete a worktree the app made, by the id list_threads reports. Uncommitted work is committed first so it stays recoverable, then the folder is removed; git-ignored files are lost. Every thread in it moves back to the project checkout. Refused while any of those threads is running. Only delete when the user asked for it, such as cleaning up after coordinated work is done.",
    input: { worktreeId: z.string().min(1).max(MAX_ID_LENGTH).describe("The worktree's ID, as list_threads reports it.") },
    readOnly: false,
    run: ({ bridge }, args) => report(async () => {
      const { notice } = await bridge.command({ type: "worktree.delete", worktreeId: args.worktreeId });
      return notice ?? `Deleted worktree ${args.worktreeId}.`;
    }),
  }),
  defineTool({
    name: "stop_thread",
    description: "Stop the run a thread has going, leaving the thread itself alone. This throws away work in progress, so only stop a run when the user asked for it.",
    input: { threadId: threadIdField },
    readOnly: false,
    run: ({ bridge, now }, args) => report(async () => {
      const { thread } = await bridge.command({ type: "run.cancel", taskId: args.threadId });
      return thread ? `Asked this thread to stop: ${describe(thread, now())}` : "The thread was not stopped.";
    }),
  }),
];

/**
 * A coordinator is woken with its threads' news, so it never holds its turn open waiting on one, and
 * it lands their work in its project's checkout, so it never moves into a worktree: work there is a thread started in one.
 */
const COORDINATOR_THREAD_TOOLS: readonly ToolDefinition<ThreadToolContext>[] = THREAD_TOOLS
  .filter((tool) => tool.name !== "wait_for_thread" && tool.name !== "move_to_worktree")
  .map((tool) => tool.name === "start_thread" ? { ...tool, input: COORDINATOR_START_INPUT } : tool);

/** A thread one working under a coordinator starts works under that coordinator too. */
const MEMBER_THREAD_TOOLS: readonly ToolDefinition<ThreadToolContext>[] = THREAD_TOOLS
  .map((tool) => tool.name === "start_thread" ? { ...tool, input: { ...ledStartInput("your coordinator's"), computer: memberComputerField } } : tool);

export function threadTools(bridge: ThreadBridge, now: () => number = Date.now, role?: CoordinationRole) {
  return bindTools({ bridge, now }, leadsThreads(role) ? COORDINATOR_THREAD_TOOLS : role === "member" ? MEMBER_THREAD_TOOLS : THREAD_TOOLS);
}

const threadInstructions = (dialect: BriefDialect) => `Use the AICodingTool thread tools, such as start_thread, list_threads and read_thread, when the user's request requires creating, fetching or acting on another AICodingTool thread, or list_projects and add_project for the projects on this computer and paired ones. App task IDs identify AICodingTool threads, not ${dialect.nativeWork}. Conversation history and app-supplied thread context are already available evidence; answering from them does not require a tool call.`;
const projectInstructions = "A thread works in one folder, and only the app can change which. A thread with no project works in the app's scratch folder, named projectless. When this is one and the user asks for a new repository, or for work in a folder of its own, never make that folder or work in it from here with mkdir, git init or cd: call add_project first, with create for a new repository, then move_to_project with the rest of the request as then, and end the turn. This thread goes on in the project on its own. To rename or move a project's folder, call move_project_folder, never mv.";
const worktreeInstructions = (dialect: BriefDialect, moves: boolean) => `When the user asks for work in a worktree, use the AICodingTool worktree tools so the app knows where each thread works. ${moves ? `To do the work in this thread, call move_to_worktree with "new" and the rest of the request as then; this thread moves into a new worktree when this turn ends and its next turn starts there on its own with then, so end the turn right after the call. Start a thread with start_thread and worktree only when the user wants the work in a separate thread.` : `Start a thread with start_thread and worktree to do it.`} Never make one yourself for that with git worktree${dialect.nativeWorktree ? ` or ${dialect.nativeWorktree}` : ""}.`;

export const THREAD_SERVER: ToolServer<{ threads?: ThreadBridge; operation?: RunOperation; coordinationRole?: CoordinationRole }> = {
  name: THREAD_SERVER_NAME,
  definitions: THREAD_TOOLS,
  /** Reading the workspace changes nothing, so it needs no approval; starting or stopping a run does. */
  grants: "read-only",
  /** A native review is already isolated in a thread of the engine's own. App thread tools would create sidebar tasks instead. */
  serve: (run) => run.threads && run.operation?.type !== "review" ? threadTools(run.threads, Date.now, run.coordinationRole) : undefined,
  brief: (offers, dialect) => [
    ...(offers() ? [threadInstructions(dialect)] : []),
    ...(offers("move_to_project") ? [projectInstructions] : []),
    ...(offers("start_thread") ? [worktreeInstructions(dialect, offers("move_to_worktree"))] : []),
  ],
};
