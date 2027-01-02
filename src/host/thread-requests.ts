import { browserPermissions, coordinatorAskRefusal, ONLY_TELLING } from "../application/workspace-reducer.js";
import { type CoordinationAnswer } from "../contracts/workspace-result.js";
import type { MoveAfterRun } from "../domain/worktree.js";
import { browserTarget, dockFor, dockOwner, terminalTarget, type WorkspaceState } from "../application/workspace-state.js";
import { threadSummary, threadWaitResult } from "../application/thread-projection.js";
import { tellsNews } from "../application/notices.js";
import { isWorking, threadActivity } from "../application/thread-activity.js";
import { computerProjects, listAcrossComputers, namedComputer, online, projectSummary, readAcrossComputers, remoteSummary, resolveThreadRead, tag, type PreparedThreadRequest } from "./thread-reads.js";
import { projectOnComputer } from "../application/computers.js";
import { coordinationMembers, memberActivity } from "../application/coordination.js";
import { canResolve, coordinatedThreadStatus } from "../application/coordinated-thread-status.js";
import type { PairedComputer } from "../application/state/computers.js";
import { newThreadSend, threadProposal, type NewThreadSend } from "../application/thread-starts.js";
import type { Subagent } from "../domain/run.js";
import type { Thread } from "../domain/thread.js";
import { modelLabel } from "../domain/agent-engine.js";
import { catalogOf } from "../application/state/engines.js";
import { projectFor, worktreeById, worktreeClaimants, worktreeFor } from "../application/thread-location.js";
import { isNews, unreadFindings } from "../domain/attention.js";
import { isOneShotSchedule } from "../domain/automation.js";
import { scheduledRun } from "../application/run-testimony.js";
import type { WorkspaceInput } from "../application/workspace-reducer.js";
import type { WorkspaceExecution } from "../application/workspace-execution.js";
import type { ExternalCommand, FindingReport, FindingResult, SimulatorRead, SimulatorReadResult, ThreadCommandResult, ThreadRequest, ThreadResponse, ThreadTranscript } from "../contracts/threads.js";
import { offlineMessage } from "../domain/computers.js";
import { findProject, normalizeProjectRoot, sameRoot, type Project } from "../domain/project.js";
import { REMOTE_UNSUPPORTED } from "../contracts/computer-capabilities.js";
import { terminalLineLimit } from "../domain/terminal.js";
import { isCoordinator, MAX_PROPOSALS, openDecisions, type CoordinationState, type DecisionRequest, type MemoryChange, type ProposalRequest, type ThreadProposal } from "../domain/coordination.js";
import { errorMessage } from "../contracts/errors.js";
import type { RuntimeDesktop } from "./runtime-desktop.js";

/** What a thread asks for that changes a thread, or puts something to the user, which Home does none of while it only tells news. */
const ACTS: ReadonlySet<ThreadRequest["op"]> = new Set(["command", "answer", "resolve", "decision", "propose"]);

/** How much page text a read returns when the caller does not say. */
const DEFAULT_PAGE_TEXT = 4_000;

/** A tool call held open until the state it waits on arrives, such as the thread it names stopping work. */
export type ThreadWaiter = {
  pending: (state: WorkspaceState) => boolean;
  settle: (state: WorkspaceState) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type ThreadWaiterList = { current: ThreadWaiter[] };

/** The runtime state and the command execution that answers each tool request. */
export type ThreadRequestHost = {
  state: () => WorkspaceState;
  desktop: Pick<RuntimeDesktop, "configureBrowserPermissions" | "captureBrowserPage" | "inspectBrowserPage" | "readBrowserPage" | "readTerminal" | "listManagedWorktrees" | "queryComputerThreads" | "describeSimulator" | "captureSimulator">;
  dispatch: (input: WorkspaceInput) => Promise<void> | void;
  execute: (input: WorkspaceInput) => WorkspaceExecution;
  waiters: ThreadWaiterList;
};

/** A thread being waited on has settled, so the waiting tool call can answer. */
export function releaseThreadWaiters(waiters: ThreadWaiterList, state: WorkspaceState) {
  const waiting = waiters.current;
  if (!waiting.length) return;
  let pending: ThreadWaiter[] | null = null;
  for (let index = 0; index < waiting.length; index += 1) {
    const waiter = waiting[index]!;
    if (waiter.pending(state)) {
      pending?.push(waiter);
    } else {
      pending ??= waiting.slice(0, index);
      clearTimeout(waiter.timer);
      waiter.settle(state);
    }
  }
  if (pending) waiters.current = pending;
}

/**
 * Reads come from the runtime projection, and writes use the shared command execution path.
 */
export async function answerThreadRequest(host: ThreadRequestHost, request: ThreadRequest, prepared?: PreparedThreadRequest | void): Promise<ThreadResponse> {
  const requestId = request.requestId;
  const ok = (result: unknown): ThreadResponse => ({ type: "thread.response", requestId, ok: true, result });
  const failed = (message: string): ThreadResponse => ({ type: "thread.response", requestId, ok: false, message });
  try {
    if (request.op === "list") {
      const { type: _type, op: _op, taskId, requestId: _requestId, ...query } = request;
      return ok(await listAcrossComputers(host, taskId, query, prepared?.stored));
    }
    if (request.op === "read") {
      return ok(await readAcrossComputers(host, request.threadId, request.limit, request.computer));
    }
    if (request.op === "wait") {
      const match = resolveThreadRead(host.state(), request.threadId);
      const threadId = match.thread.id;
      if (!match.computer) {
        const { state, timedOut } = await waitFor(host, (state) => isWorking(state, threadId), request.timeoutMs);
        const waited = threadWaitResult(state, threadId, timedOut);
        if (!timedOut && threadId !== request.taskId) await host.dispatch({ type: "task.result-collected", taskId: threadId });
        return ok(waited);
      }
      /** A paired computer's thread is watched in the state it keeps publishing, which settles it here as it settles there. */
      const computerId = match.computer.id;
      online(match.computer, "waited on");
      const holder = (state: WorkspaceState) => state.computers.paired.find((computer) => computer.id === computerId);
      const { state, timedOut } = await waitFor(host, (state) => {
        const computer = holder(state);
        return computer?.status === "connected" && Boolean(computer.state && isWorking(computer.state, threadId));
      }, request.timeoutMs);
      const computer = holder(state);
      if (!computer) return failed("That computer is no longer paired.");
      online(computer, "waited on");
      const waited = computer.state ? threadWaitResult(computer.state, threadId, timedOut) : null;
      if (!waited) return failed(`No thread has the ID ${threadId}.`);
      /** A thread whose history that computer has not loaded is mirrored without its messages, so its reply is read from there. */
      const unloaded = Boolean(computer.state?.threads.find((thread) => thread.id === threadId)?.historySummary);
      const reply = waited.reply === null && unloaded ? lastReply(await readAcrossComputers(host, threadId, MAX_REMOTE_MESSAGES, computerId)) : waited.reply;
      return ok({ ...waited, reply, thread: { ...waited.thread, computer: tag(computer) } });
    }
    if (ACTS.has(request.op) && host.state().threads.some((thread) => thread.id === request.taskId && tellsNews(thread))) return failed(ONLY_TELLING);
    if (request.op === "browser") {
      const state = host.state();
      if (state.browserApproval?.taskId === request.taskId) return ok({ kind: "awaiting-approval", url: state.browserApproval.url });
      /** A run reaches its own thread's dock, whichever dock the user has on screen. */
      const dock = dockFor(state, dockOwner(state, request.taskId));
      if (request.read.op === "tabs") return ok({ kind: "tabs", tabs: dock.browserTabs });
      const tab = browserTarget(dock, request.read.tabId);
      if (!tab) return ok({ kind: "no-tab" });
      await host.desktop.configureBrowserPermissions(browserPermissions(host.state()));
      if (request.read.op === "screenshot") {
        const shot = await host.desktop.captureBrowserPage(tab.id, request.read.fullPage === true, request.read.timeoutMs, request.taskId);
        return shot ? ok({ kind: "shot", shot }) : ok({ kind: "no-tab" });
      }
      if (request.read.op === "console" || request.read.op === "network" || request.read.op === "wait") {
        const { tabId: _tabId, ...inspection } = request.read;
        const inspected = await host.desktop.inspectBrowserPage(tab.id, inspection, request.taskId);
        return inspected ? ok(inspected) : ok({ kind: "no-tab" });
      }
      const snapshot = await host.desktop.readBrowserPage(tab.id, request.read.textLimit ?? DEFAULT_PAGE_TEXT, request.read.timeoutMs, request.taskId);
      return snapshot ? ok({ kind: "snapshot", snapshot }) : ok({ kind: "no-tab" });
    }
    if (request.op === "terminal") {
      const state = host.state();
      const dock = dockFor(state, dockOwner(state, request.taskId));
      if (request.read.op === "terminals") return ok({ kind: "terminals", terminals: dock.terminals });
      const terminal = terminalTarget(dock, request.read.terminalId, request.taskId);
      if (!terminal) return ok({ kind: "no-terminal" });
      const text = await host.desktop.readTerminal(terminal.id, {
        lines: terminalLineLimit(request.read.lines),
        ...(request.read.match ? { match: request.read.match } : {}),
      });
      if (!text) return ok({ kind: "no-terminal" });
      const { taskId: _thread, id: _id, ...record } = terminal;
      return ok({ kind: "snapshot", snapshot: { terminalId: terminal.id, ...record, ...text } });
    }
    if (request.op === "simulator") return ok(await readSimulator(host, request.taskId, request.read));
    if (request.op === "notify") return ok(await raiseFinding(host, request.taskId, request.report));
    if (request.op === "nothing-to-report") return ok(await reportNothing(host, request.taskId, request.checked));
    if (request.op === "report") return ok(await reportToCoordinator(host, request.taskId, request.state, request.summary));
    if (request.op === "decision") return ok(await raiseDecision(host, request.taskId, request.request));
    if (request.op === "answer") return ok(await answerDecision(host, request.taskId, request.decisionId, request.answer));
    if (request.op === "resolve") return ok(await resolveThread(host, request.taskId, request.threadId));
    if (request.op === "memory") return ok(await rememberFor(host, request.taskId, request.change));
    if (request.op === "propose") return ok(await proposeThreads(host, request.taskId, request.proposals));
    if (request.op === "projects") return ok(computerProjects(host.state(), request.computer ?? "all"));
    const { command } = request;
    const before = host.state();
    if (command.type === "project.add") return ok(await addProject(host, command, request.computer === undefined ? null : namedComputer(before, request.computer, "A project is added")));
    if (command.type === "project.move-folder") return ok(await moveProjectFolder(host, command, request.taskId));
    /** A browser or simulator command acts on a panel rather than a thread, so it answers with the panel's own error. */
    if (command.type.startsWith("browser.") || command.type.startsWith("simulator.")) {
      const result = await host.execute(command).completed;
      return result.ok ? ok({ thread: null }) : failed(result.message);
    }
    if (command.type === "subagent.start" || command.type === "subagent.message") {
      const working = command.type === "subagent.message" && before.subagents[command.taskId]?.filter((subagent) => subagent.status === "working").map((subagent) => subagent.id);
      const result = await host.execute(command).completed;
      if (!result.ok) return failed(result.message);
      const subagent = host.state().subagents[command.taskId]?.find((subagent) => subagent.id === result.subagentId);
      if (!subagent) return failed("That subagent is no longer in the thread.");
      const said = !working ? `Started the subagent "${subagent.description}", ID ${subagent.id}, on ${subagentRuns(host.state(), subagent)}.`
        : working.includes(subagent.id) ? `"${subagent.description}" is still working and takes your message in as it goes.`
        : `"${subagent.description}" is back at work on your message, with all it knew.`;
      return ok({ thread: null, notice: `${said} Its result reaches you as a message when it is done.` });
    }
    if (command.type === "worktree.delete") {
      const root = before.worktrees.find((worktree) => worktree.id === command.worktreeId)?.root;
      if (root && before.deletingWorktrees.includes(root)) return failed("That worktree is already being deleted.");
      const result = await host.execute(command).completed;
      if (!result.ok) return failed(result.message);
      const notice = host.state().worktreeManagementNotice;
      return ok({ thread: null, ...(notice ? { notice } : {}) });
    }
    /** A thread is named the way the tools name it, and found on this computer or a paired one. */
    const target = command.taskId === undefined ? null : resolveThreadRead(before, command.taskId);
    const caller = before.threads.find((thread) => thread.id === request.taskId);
    if ((command.type === "task.send" || command.type === "task.move-worktree" || command.type === "task.move-project" || command.type === "task.dismiss" || command.type === "task.set-pinned") && command.taskId === undefined && !caller) {
      return failed(`No thread has the ID ${request.taskId}.`);
    }
    /** A thread moving itself is mid-run, so it goes once that run ends; a move naming no thread is the caller's. */
    const moves = command.type === "task.move-worktree" || command.type === "task.move-project";
    const ownMove = moves && caller && (command.taskId === undefined || target?.thread.id === caller.id && !target.computer)
      ? { ...command, taskId: caller.id, afterRun: true as const }
      : undefined;
    if (moves && command.then !== undefined && !ownMove) return failed(MOVE_FOLLOW_UP_ERROR);
    /** A dismiss or a pin naming no thread is the caller's own. */
    const ownRow = (command.type === "task.dismiss" || command.type === "task.set-pinned") && command.taskId === undefined && caller ? { ...command, taskId: caller.id } : undefined;
    const named = ownMove ?? ownRow ?? (target ? { ...command, taskId: target.thread.id } as typeof command : command);
    /** What no thread asks of a coordinator is refused before it goes anywhere, here or on a paired computer. */
    const subject = target?.computer ? target.thread : before.threads.find((thread) => thread.id === named.taskId);
    const refusal = subject && (named.type === "task.move-worktree" || named.type === "task.set-role")
      && coordinatorAskRefusal(subject, named, !target?.computer && before.creatingWorktrees.includes(subject.id));
    if (refusal) return failed(refusal);
    /** A new thread starts by the rules every start shares; a command for an existing thread goes where that thread is. */
    const start = named.type === "task.send" && named.taskId === undefined && caller
      ? newThreadSend(before, caller, named, request.computer === undefined ? undefined : namedComputer(before, request.computer), request.noProject)
      : null;
    if (start && "error" in start) return failed(start.error);
    if (start?.elsewhere) {
      if (start.lead) return ok(await startUnderLead(host, caller!, start.elsewhere, named as NewThreadSend));
      return ok(await commandElsewhere(host, start.elsewhere, start.command, caller, request.noProject));
    }
    if (target?.computer) return ok(await commandElsewhere(host, target.computer, named, caller));
    /** A message a thread sends names the thread it came from, even one to itself, so it is never taken for the user's. */
    const signed = start ? start.command : named.type === "task.send" && caller ? { ...named, from: caller.id } : named;
    const result = await host.execute(signed).completed;
    if (!result.ok) return failed(result.message);
    const after = host.state();
    const taskId = result.taskId ?? named.taskId;
    const thread = after.threads.find((thread) => thread.id === taskId);
    const waiting = ownMove && thread && after.movesAfterRun[thread.id];
    const notice = waiting ? movesAfterTurn(after, thread, waiting) : undefined;
    return ok({ thread: thread ? threadSummary(after, thread) : null, ...(notice ? { notice } : {}) });
  } catch (error) {
    return failed(errorMessage(error));
  }
}

/** What a subagent the app runs runs on, by the names a picker gives them. */
function subagentRuns(state: WorkspaceState, { engine, model, effort }: Subagent) {
  return [model ? modelLabel(catalogOf(state), engine, model) : "its engine's own model", ...(effort ? [`${effort} effort`] : [])].join(" at ");
}

const MOVE_FOLLOW_UP_ERROR = "Only a thread moving itself passes then. To have another thread go on after its move, message it with message_thread.";

/** What a thread moving itself is told: where it is until this turn ends, and where and how its next turn starts. */
function movesAfterTurn(state: WorkspaceState, thread: Thread, { destination, then }: MoveAfterRun) {
  const project = projectFor(state, thread)?.root;
  const there = destination.kind === "worktree" ? worktreeById(state, destination.id)?.root
    : destination.kind === "new" ? "a new worktree"
    : destination.kind === "project" ? state.projects.find((item) => item.id === destination.id)?.root
    : destination.kind === "folder" ? destination.root
    : project;
  const here = worktreeFor(state, thread)?.root ?? project ?? "the app's scratch folder";
  const next = then ? "its next turn starts there on its own with what you passed as then. End this turn now, and do that work there" : "its next turn starts there";
  if (destination.kind === "folder") return `The project's folder moves to ${there} when this turn ends, and ${next}. Until then it stays at ${project}, so do not move it yourself.`;
  return `This thread moves to ${there} when this turn ends, and ${next}. Until then it stays in ${here}, and file changes already made there stay behind.`;
}

/** The device a thread's own dock shows, which is the only one its run drives. */
function dockSimulator(state: WorkspaceState, taskId: string) {
  const udid = dockFor(state, dockOwner(state, taskId)).simulatorId;
  return udid ? state.simulator.devices.find((device) => device.udid === udid) : undefined;
}

async function readSimulator(host: ThreadRequestHost, taskId: string, read: SimulatorRead): Promise<SimulatorReadResult> {
  const before = host.state();
  if (before.simulator.availability.status === "unsupported") return { kind: "no-simulator", reason: before.simulator.availability.reason };
  if (!before.simulator.devices.length) return { kind: "no-simulator", reason: "This Mac has no iOS simulators. Add one in Xcode." };
  if (!dockSimulator(before, taskId)) return { kind: "no-simulator", reason: "Open the simulator first with simulator_open." };
  if (read.op === "status") {
    const settledBoot = (state: WorkspaceState) => {
      const device = dockSimulator(state, taskId);
      return Boolean(device && state.simulator.booting.includes(device.udid));
    };
    const { state } = await waitFor(host, settledBoot, read.timeoutMs);
    const device = dockSimulator(state, taskId)!;
    const error = state.simulator.errors[device.udid];
    return { kind: "status", device, booted: device.state === "booted", ...(error ? { error } : {}) };
  }
  const device = dockSimulator(before, taskId)!;
  if (device.state !== "booted") return { kind: "no-simulator", reason: `${device.name} is not running yet. Call simulator_open and wait for it.` };
  const [snapshot, shot] = await Promise.all([
    host.desktop.describeSimulator(device.udid, device.name),
    read.screenshot ? host.desktop.captureSimulator(device.udid) : Promise.resolve(undefined),
  ]);
  return { kind: "snapshot", snapshot, ...(shot ? { shot } : {}) };
}

/** Holds the call until `pending` stops holding, or until the time runs out. */
function waitFor(host: ThreadRequestHost, pending: (state: WorkspaceState) => boolean, timeoutMs: number): Promise<{ state: WorkspaceState; timedOut: boolean }> {
  if (!pending(host.state())) return Promise.resolve({ state: host.state(), timedOut: false });
  return new Promise((resolve) => {
    const waiter: ThreadWaiter = {
      pending,
      settle: (state) => resolve({ state, timedOut: false }),
      timer: setTimeout(() => {
        host.waiters.current = host.waiters.current.filter((item) => item !== waiter);
        resolve({ state: host.state(), timedOut: true });
      }, timeoutMs),
    };
    host.waiters.current.push(waiter);
  });
}

/** As many messages as a paired computer hands over in one read. */
const MAX_REMOTE_MESSAGES = 200;

function lastReply(transcript: ThreadTranscript): string | null {
  for (let index = transcript.messages.length - 1; index >= 0; index -= 1) {
    if (transcript.messages[index]!.kind === "assistant") return transcript.messages[index]!.text;
  }
  return null;
}

const SIGNED_SEND = "command:task.send:sender";
const SIGNED_MOVE = "command:task.move-worktree:sender";
const SIGNED_ROLE = "command:task.set-role:sender";

/** How long a thread just started on a paired computer is given to show up in the state that computer publishes. */
const ARRIVAL_MS = 5_000;

/**
 * A command for a paired computer's thread, or for a new thread there, goes through the reducer,
 * which carries it to that computer. The message says which thread sent it, since that computer
 * may not hold this one's threads, and a new thread starts in the project there that this one's
 * own project matches unless another is named, or in none when `noProject` says so.
 */
async function commandElsewhere(host: ThreadRequestHost, computer: PairedComputer, command: Exclude<ExternalCommand, { type: `project.${string}` }>, caller: Thread | undefined, noProject = false): Promise<ThreadCommandResult> {
  online(computer, "reached");
  if (!computer.state) throw new Error(`${computer.name} has not sent its threads yet. Try again once it is connected.`);
  const state = host.state();
  const sender = caller ? { threadId: caller.id, title: caller.title, computer: state.computers.name || "another computer" } : undefined;
  /** A build from before capabilities were told names none and would take the message as the user's, so a signed one needs the capability named. */
  if (command.type === "task.send" && sender && !computer.capabilities?.includes(SIGNED_SEND)) throw new Error(REMOTE_UNSUPPORTED);
  if (command.type === "task.send" && command.taskId === undefined) {
    const own = state.projects.find((project) => project.id === caller?.projectId);
    const found = noProject ? null : projectOnComputer(computer, command.project, own);
    if (found && "error" in found) throw new Error(command.project === undefined ? `${found.error} Pass noProject to start it there without one.` : found.error);
    const result = await host.execute({ ...command, computerId: computer.id, ...(found ? { project: found.project.id } : {}), ...(sender ? { sender } : {}) }).completed;
    if (!result.ok) throw new Error(result.message);
    return startedThere(host, computer, result.taskId);
  }
  /** A move or a role says which thread asked where that computer can hear it, so it holds them to the rules a thread keeps there too. */
  const signed = command.type === "task.send" && sender ? { ...command, sender }
    : command.type === "task.move-worktree" && sender && computer.capabilities?.includes(SIGNED_MOVE) ? { ...command, sender }
    : command.type === "task.move-project" && sender ? { ...command, sender }
    : command.type === "task.set-role" && sender && computer.capabilities?.includes(SIGNED_ROLE) ? { ...command, sender }
    : command;
  const result = await host.execute(signed).completed;
  if (!result.ok) throw new Error(result.message);
  return { thread: command.taskId === undefined ? null : remoteSummary(host.state(), computer.id, command.taskId) };
}

/**
 * Adds a folder as a project, here or on `computer`, and names it as a start takes it. It changes
 * nothing on screen: the outcome, good or bad, is this answer alone.
 */
async function addProject(host: ThreadRequestHost, command: Extract<ExternalCommand, { type: "project.add" }>, computer: PairedComputer | null): Promise<ThreadCommandResult> {
  if (computer) {
    if (computer.status !== "connected") throw new Error(offlineMessage(computer));
    if (!computer.state) throw new Error(`${computer.name} has not sent its projects yet. Try again once it is connected.`);
  }
  const result = await host.execute({ ...command, ...(computer ? { computerId: computer.id } : {}), quiet: true }).completed;
  if (!result.ok) throw new Error(computer ? `On ${computer.name}: ${result.message}` : result.message);
  const { projectId } = result;
  /** An older build says only that it added the folder, which its path then finds. */
  const added = (project: Project) => projectId === undefined ? endsAt(project.root, command.root) : project.id === projectId;
  const find = (state: WorkspaceState) => (computer ? state.computers.paired.find((item) => item.id === computer.id)?.state : state)?.projects.find(added);
  const { state } = await waitFor(host, (state) => !find(state), ARRIVAL_MS);
  const project = find(state);
  const where = computer ? ` on ${computer.name}` : "";
  return project ? { thread: null, project: projectSummary(project) } : { thread: null, notice: `Added ${command.root}${where}. list_projects shows it once that computer has sent it.` };
}

/**
 * Moves a project's folder on this computer, named the way the tools name a project. A thread at work
 * in it is told where it will be instead, since the folder stays under it until its turn ends.
 */
async function moveProjectFolder(host: ThreadRequestHost, command: Extract<ExternalCommand, { type: "project.move-folder" }>, callerId: string): Promise<ThreadCommandResult> {
  const before = host.state();
  const found = findProject(before.projects, command.projectId);
  if ("error" in found) throw new Error(found.error);
  const projectId = found.project.id;
  const own = before.threads.some((thread) => thread.id === callerId && thread.projectId === projectId);
  if (command.then !== undefined && !own) throw new Error("Only a thread working in the project passes then. The folder moves at once for any other, so go on in this turn.");
  const result = await host.execute({ ...command, projectId, ...(own ? { afterRun: callerId } : {}) }).completed;
  if (!result.ok) throw new Error(result.message);
  const after = host.state();
  const thread = after.threads.find((item) => item.id === callerId);
  const waiting = own && thread && after.movesAfterRun[callerId];
  if (waiting) return { thread: null, notice: movesAfterTurn(after, thread, waiting) };
  const project = after.projects.find((item) => item.id === projectId);
  return { thread: null, ...(project ? { project: projectSummary(project) } : {}) };
}

/** Whether `root` is the folder a caller named, whose `~` only the computer holding it can read. */
function endsAt(root: string, named: string): boolean {
  return named.startsWith("~/") ? normalizeProjectRoot(root).endsWith(normalizeProjectRoot(named.slice(1))) : sameRoot(root, named);
}

/** A thread a coordinator, or one of the threads under it, starts on a paired computer, where it works under that coordinator. */
async function startUnderLead(host: ThreadRequestHost, caller: Thread, computer: PairedComputer, command: NewThreadSend): Promise<ThreadCommandResult> {
  const result = await host.execute({ type: "coordination.start-elsewhere", taskId: caller.id, startId: crypto.randomUUID(), computer: computer.id, command }).completed;
  if (!result.ok) throw new Error(result.message);
  return startedThere(host, computer, result.taskId);
}

/** A thread just started on a paired computer, as that computer's published state shows it once it does. */
async function startedThere(host: ThreadRequestHost, computer: PairedComputer, taskId: string | undefined): Promise<ThreadCommandResult> {
  if (taskId === undefined) throw new Error(`${computer.name} did not say which thread it started.`);
  const arrived = await waitFor(host, (state) => !remoteSummary(state, computer.id, taskId), ARRIVAL_MS);
  const thread = remoteSummary(arrived.state, computer.id, taskId);
  return thread ? { thread } : { thread: null, notice: `Started thread ${taskId} on ${computer.name}.` };
}

/** What the tools say when the caller is not a scheduled run at all. Nothing is written for one. */
const UNSCHEDULED = "This turn is not a scheduled run, so there is nothing to surface or to silence and nothing was recorded. Say what you found in your reply instead; these two tools are only for a run the automation's schedule started.";

function unreadCount(host: ThreadRequestHost, threadId: string) {
  const thread = host.state().threads.find((item) => item.id === threadId);
  return thread ? unreadFindings(thread).length : 0;
}

/** The newest finding a thread carries, named so two reads of it can be compared. */
function newestFindingId(state: WorkspaceState, threadId: string) {
  return state.threads.find((thread) => thread.id === threadId)?.findings?.at(-1)?.id;
}

/** A run the user answered or steered into is theirs from then on, and what it finds answers them. */
const TAKEN_OVER = "The user joined this run while the report was going in, so it is theirs to answer now and nothing was recorded. Tell them what you found in your reply instead.";

/**
 * Records what a run found. The command goes in whatever the thread does with it, so a run that
 * raises an issue the thread has not heard of can never afterwards be settled unseen.
 *
 * The answer reports what the thread did, read back after the fact: predicting it from the state
 * beforehand told the run its report was raised in the very cases the thread went on to drop it.
 */
async function raiseFinding(host: ThreadRequestHost, threadId: string, report: FindingReport): Promise<FindingResult> {
  const before = host.state();
  const thread = before.threads.find((item) => item.id === threadId);
  if (!thread || !scheduledRun(before, threadId)) return { recorded: false, note: UNSCHEDULED };
  const known = !isNews(thread, report.key);
  const newestBefore = newestFindingId(before, threadId);
  await host.dispatch({ type: "automation.notify", taskId: threadId, ...report });
  if (newestFindingId(host.state(), threadId) === newestBefore) {
    if (known) return { recorded: false, note: `This thread already carries a finding keyed "${report.key}", so the same one was held back. Raising only what it already knows lets this run settle unseen.` };
    return { recorded: false, note: TAKEN_OVER };
  }
  const unread = unreadCount(host, threadId);
  const carried = unread === 0
    ? "The user is looking at this thread, so it is already seen"
    : `This thread now carries ${unread} unread ${unread === 1 ? "finding" : "findings"}`;
  return { recorded: true, note: `Raised. ${carried}, and the run surfaces when it settles.` };
}

/** A run saying it looked and found nothing: it answers for the tick without raising anything, which is what leaves a quiet one its silence. */
async function reportNothing(host: ThreadRequestHost, threadId: string, checked: string): Promise<FindingResult> {
  const active = scheduledRun(host.state(), threadId);
  if (!active) return { recorded: false, note: UNSCHEDULED };
  await host.dispatch({ type: "automation.nothing-to-report", taskId: threadId, checked });
  if (active.notified) return { recorded: false, note: "This run already raised something new, so it surfaces anyway and what it found stands." };
  if (!active.quiet) return { recorded: true, note: `Noted. ${loudRunNote(host.state(), threadId)}` };
  return { recorded: true, note: "Noted. This run settles without reaching the user." };
}

/** Why a scheduled run surfaces however it ends, so the run tells the user that rather than calling itself quiet. */
function loudRunNote(state: WorkspaceState, threadId: string) {
  const automation = state.automations.find((item) => item.taskId === threadId);
  if (automation && isOneShotSchedule(automation.schedule)) return "A one-time run always surfaces, this one included.";
  if (automation?.surfaceWhen) return "The user started this run by hand, so it surfaces however it ends.";
  return "This automation has no quiet sentence, so every run of it surfaces, this one included.";
}

/**
 * A thread's own report, decision or memory change, handed to the window, which answers with what it
 * recorded or why it recorded nothing as of when it takes the request, whatever waited ahead of it.
 */
async function answered(host: ThreadRequestHost, input: Extract<WorkspaceInput, { type: "coordination.reported" | "coordination.decision-raised" | "coordination.remembered" }>): Promise<CoordinationAnswer> {
  const execution = host.execute(input);
  const accepted = await execution.accepted;
  await execution.completed;
  if (!accepted.ok) throw new Error(accepted.message);
  return accepted.answer ?? { recorded: true };
}

/** A thread under a coordinator saying where its work stands. Its coordinator hears it when this turn ends. */
async function reportToCoordinator(host: ThreadRequestHost, threadId: string, state: CoordinationState, summary: string): Promise<FindingResult> {
  const answer = await answered(host, { type: "coordination.reported", taskId: threadId, state, summary });
  if (!answer.recorded) return { recorded: false, note: answer.reason };
  if (state === "working") return { recorded: true, note: "Noted. Progress is not passed on; report again when you are blocked, done, or failed." };
  return { recorded: true, note: "Reported. Your coordinator hears it when this turn ends." };
}

/** Raises a choice: a coordinator's own to the user, and that of a thread under one to its coordinator first. */
async function raiseDecision(host: ThreadRequestHost, threadId: string, request: DecisionRequest): Promise<FindingResult> {
  const answer = await answered(host, { type: "coordination.decision-raised", taskId: threadId, request });
  if (!answer.recorded) return { recorded: false, note: answer.reason };
  const own = isCoordinator(host.state().threads.find((item) => item.id === threadId));
  return { recorded: true, note: `Raised. ${own ? "The user sees it now, and their answer" : "The answer, your coordinator's or the user's,"} arrives in this thread as a message. If you cannot go on without it, end your turn.` };
}

/** The coordinator asking, and the threads it may act on: those under it, wherever they are. */
function leadAndMembers(state: WorkspaceState, threadId: string) {
  const lead = state.threads.find((item) => item.id === threadId);
  if (!lead || !isCoordinator(lead)) throw new Error("Only a coordinator does this for its threads.");
  return { lead, members: coordinationMembers(state, lead.id) };
}

const SIGNED_ANSWER = "command:decision.answer:sender";

/** A coordinator answering a decision still open on itself or a thread under it. The thread hears whose answer it is. */
async function answerDecision(host: ThreadRequestHost, threadId: string, decisionId: string, answer: string): Promise<{ note: string }> {
  const state = host.state();
  const { lead, members } = leadAndMembers(state, threadId);
  const asks = (thread: Thread) => openDecisions(thread).some((decision) => decision.id === decisionId);
  const answered = { type: "decision.answer" as const, decisionId, answer };
  if (asks(lead)) {
    await accepted(host, { ...answered, taskId: lead.id, from: lead.id });
    return { note: "Closed." };
  }
  const member = members.find(({ thread }) => asks(thread));
  if (!member) throw new Error(`No open decision has the ID ${decisionId}. It may have been answered already.`);
  if (member.computer) {
    online(member.computer, "answered");
    /** A build that cannot hear whose answer it is would take it as the user's. */
    if (!member.computer.capabilities?.includes(SIGNED_ANSWER)) throw new Error(`${REMOTE_UNSUPPORTED} Leave this one to the user.`);
  }
  const signed = member.computer ? { sender: { threadId: lead.id, title: lead.title, computer: state.computers.name || "another computer" } } : { from: lead.id };
  await accepted(host, { ...answered, taskId: member.thread.id, ...signed });
  return { note: `Answered. "${member.thread.title}" carries on with it.` };
}

/** A coordinator filing a thread under it away, as the user does from its card, along with a checkout nothing is left in. */
async function resolveThread(host: ThreadRequestHost, threadId: string, reference: string): Promise<{ note: string }> {
  const { members } = leadAndMembers(host.state(), threadId);
  const found = resolveThreadRead(host.state(), reference).thread;
  const member = members.find(({ thread }) => thread.id === found.id);
  if (!member) throw new Error(`"${found.title}" does not work under you.`);
  if (member.computer) online(member.computer, "reached");
  const { status } = coordinatedThreadStatus(member.thread, memberActivity(member, threadActivity(host.state())));
  if (status === "resolved") return { note: `"${member.thread.title}" is resolved already.` };
  if (!canResolve(status)) throw new Error(`"${member.thread.title}" is still working or waits on an answer, so it cannot be resolved yet.`);
  await accepted(host, { type: "task.resolve", taskId: member.thread.id });
  const checkout = member.computer ? "" : await clearedCheckout(host, member.thread.id);
  return { note: `Resolved "${member.thread.title}".${checkout}` };
}

/**
 * Deletes the checkout of a thread just resolved once all of it is on a branch of the project and no
 * other open thread works there. Says what became of it, or nothing when the thread had none to itself.
 */
async function clearedCheckout(host: ThreadRequestHost, threadId: string): Promise<string> {
  const state = host.state();
  const worktree = worktreeFor(state, state.threads.find((item) => item.id === threadId));
  if (!worktree || worktreeClaimants(state, worktree.id).some((thread) => thread.resolvedAt === undefined && thread.archivedAt === undefined)) return "";
  const read = await host.desktop.listManagedWorktrees(worktree.root).catch(() => []);
  const status = read.find((item) => item.root === worktree.root)?.status;
  if (!status || status.changedFiles === null || !status.comparison) return "";
  if (status.changedFiles) return " Its worktree stays: it holds changes no one committed.";
  if (status.comparison.ahead) return ` Its worktree stays: it holds commits that are not in ${status.comparison.branch}.`;
  /** Read now, since a thread there may have been set to work again meanwhile. */
  const { working, monitoring } = threadActivity(host.state());
  if (worktreeClaimants(host.state(), worktree.id).some((thread) => working.has(thread.id) || monitoring.has(thread.id))) return " Its worktree stays: something is still running there.";
  const deleted = await host.execute({ type: "worktree.delete", worktreeId: worktree.id }).completed;
  return deleted.ok ? " Its worktree is deleted: everything in it had landed." : "";
}

/** Carries a coordinator's word out, throwing why when it was refused. */
async function accepted(host: ThreadRequestHost, input: WorkspaceInput): Promise<void> {
  const result = await host.execute(input).completed;
  if (!result.ok) throw new Error(result.message);
}

/** What a coordinator and every thread it starts from now on read, said back as the coordinator's tools answer. */
const READ_FROM_NOW = "You and every thread you start from now on read it.";

/** A coordinator changing its own memory. A refusal answers the tool rather than reaching the user; once made, the saved note is read back. */
async function rememberFor(host: ThreadRequestHost, threadId: string, change: MemoryChange): Promise<{ note: string }> {
  const answer = await answered(host, { type: "coordination.remembered", taskId: threadId, change });
  if (!answer.recorded) throw new Error(answer.reason);
  const memory = host.state().threads.find((item) => item.id === threadId)?.memory;
  if (change.kind === "purpose") return { note: memory?.purpose ? `Purpose set. ${READ_FROM_NOW}` : "Purpose cleared." };
  if (change.kind === "forget") return { note: `Forgot [${change.noteId}].` };
  /** The window named the note the change saved, so a note that matches it only in text is never taken for it. */
  const saved = answer.noteId === undefined ? undefined : memory?.notes.find((note) => note.id === answer.noteId);
  if (!saved || saved.text !== change.text.trim()) throw new Error("The note could not be saved. Try again.");
  return { note: `Saved as [${saved.id}]. ${READ_FROM_NOW}` };
}

const PROPOSALS_FULL = `At most ${MAX_PROPOSALS} suggestions wait at once. Wait for the user to start or dismiss some.`;

/** One suggestion checked as its start would be, on the paired computer it names when it names one. */
function checkedProposal(state: WorkspaceState, lead: Thread, request: ProposalRequest, at: number): ReturnType<typeof threadProposal> {
  try {
    return threadProposal(state, lead, request, at, request.computer === undefined ? undefined : namedComputer(state, request.computer));
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/**
 * Files suggestions on their coordinator, as many as it has room for, and reads back the ones it
 * kept, since the user may have filled the room meanwhile.
 */
async function fileProposals(host: ThreadRequestHost, leadId: string, proposals: readonly ThreadProposal[]): Promise<Set<string>> {
  if (proposals.length) await host.dispatch({ type: "coordination.proposed", taskId: leadId, proposals: [...proposals] });
  const held = new Set(host.state().threads.find((item) => item.id === leadId)?.proposals?.map((proposal) => proposal.id));
  return new Set(proposals.flatMap((proposal) => held.has(proposal.id) ? [proposal.id] : []));
}

/**
 * A coordinator suggesting threads. Each is checked now as its start would be, so what cannot start
 * comes straight back, item by item, and only what can waits for the user. Nothing starts here.
 */
async function proposeThreads(host: ThreadRequestHost, threadId: string, requests: ProposalRequest[]): Promise<{ note: string }> {
  const state = host.state();
  const lead = state.threads.find((item) => item.id === threadId);
  if (!lead || !isCoordinator(lead)) throw new Error("Only a coordinator suggests threads.");
  const at = Date.now();
  const checked = requests.map((request) => ({ request, made: checkedProposal(state, lead, request, at) }));
  const kept = await fileProposals(host, threadId, checked.flatMap(({ made }) => "error" in made ? [] : [made.proposal]));
  const lines = checked.flatMap(({ request, made }) => {
    if ("error" in made) return [`Not suggested "${request.title}": ${made.error}`];
    return kept.has(made.proposal.id) ? [] : [`Not suggested "${made.proposal.title}": ${PROPOSALS_FULL}`];
  });
  if (!kept.size) throw new Error(lines.join("\n"));
  const said = `Suggested ${kept.size === 1 ? "1 thread" : `${kept.size} threads`}. The user starts the ones they want; you hear from each once it ends a turn.`;
  return { note: [said, ...lines].join("\n") };
}
