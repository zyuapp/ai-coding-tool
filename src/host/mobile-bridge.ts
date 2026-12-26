import { subagentRead, workflowRead } from "../application/mobile-background.js";
import { mobileArchivedThreads, mobileThreadHistory, mobileThreadRead, phoneEditsQueued, phoneReachesThread, projectMobileView, remoteMemberHolder, saysQueuedGone } from "../application/mobile-projection.js";
import { mobileFind } from "../application/mobile-find.js";
import { mobileWorktrees } from "../application/mobile-settings.js";
import type { WorkspaceState } from "../application/workspace-state.js";
import { wholeActivity } from "../domain/run.js";
import type { Thread } from "../domain/thread.js";
import { reduce } from "../application/workspace-reducer.js";
import { newestUnreadFinding } from "../domain/attention.js";
import type { ThreadStart } from "../contracts/task-commands.js";
import type { WorkspaceExecution } from "../application/workspace-execution.js";
import type { WorkspaceEffect, WorkspaceInput } from "../application/workspace-reducer.js";
import type { WorkspaceCommandResult } from "../contracts/workspace-result.js";
import type { AppCommand } from "../contracts/commands.js";
import type { CommandDiscoveryResult } from "../contracts/ipc.js";
import { isMobileQuery, isMobileRequest, type MobileQuery, type MobileRequest, type MobileResponse, type MobileView } from "../contracts/mobile.js";
import { commandTakesThread, isPhoneCommand, isWorkspaceViewInput } from "../contracts/workspace-view-input.js";
import { PHONE_DRAFT_FIELDS, type PhoneDraft } from "./phone-drafts.js";
import type { RuntimeDesktop } from "./runtime-desktop.js";
import type { MobileServerState } from "../domain/mobile.js";
import { threadFileRoots, threadWorkspaceId, threadWorkspaceRoot } from "../application/thread-location.js";
import { messageImagePath } from "../domain/message-artifacts.js";
import { drainingQueued, editableQueued, QUEUED_SENT } from "../application/state/runs.js";
import { REMOTE_UNSUPPORTED } from "../contracts/computer-capabilities.js";
import { errorMessage } from "../contracts/errors.js";
import type { EffectHandlers, EffectHost } from "./effect-host.js";
import { terminalHolder } from "../application/computers.js";
import { ownerOfBrowserTab, ownerOfTerminal } from "../application/workspace-dock.js";
import type { MobileSimulators } from "../contracts/mobile-panels.js";
import type { HostModule } from "./host-module.js";
import type { RuntimeSubscriptionHost } from "./runtime-subscriptions.js";

/** What a phone is refused with when it sends something outside the surface open to it. */
export const MOBILE_REFUSED = "That command is not one a phone may send.";

/** What a phone is refused with when it asks to edit a queued message carrying more than words. */
export const MOBILE_QUEUED_NOT_WORDS = "A message with images, files, pasted text or notes can only be edited on the computer.";

/** What a phone is refused with when it asks to review a thread that has no checkout. */
export const MOBILE_NO_CHECKOUT = "This thread has no checkout to review.";

/** What a phone is refused with when it asks for a shell in no dock it shows. */
export const MOBILE_NO_TERMINAL = "That terminal is no longer available.";

/** The reads a phone's queries are answered from. Content only; state never travels this way. */
type MobileBridgeReader = Pick<RuntimeDesktop, "diffSummary" | "diffPatch" | "commits" | "directories" | "prepareDictation" | "transcribeAudio" | "readMessageImage" | "commands" | "projectlessWorkspace" | "branches" | "pullRequest" | "readSentImage" | "readFile" | "terminalPage" | "captureBrowserPage" | "fitBrowserPage" | "captureSimulator" | "listSimulators" | "phoneShot" | "loadSubagentActivity">;

/** The runtime state and the command execution that answers each phone request. */
export type MobileBridgeHost = {
  state: () => WorkspaceState;
  dispatch: (input: WorkspaceInput) => Promise<void> | void;
  execute: (command: AppCommand) => WorkspaceExecution;
  /** Absent in a host that answers no queries, which refuses them rather than read nothing. */
  read?: MobileBridgeReader;
  /** Loads a thread's stored transcript into the workspace, which a thread not on screen has yet to do. */
  hydrate?: (taskId: string) => Promise<void>;
  /** What each phone has on its screen. */
  phones: PhoneViews;
  /** Pushes each phone what it should now see, for a change the workspace itself did not make. */
  refresh: () => void;
};

/**
 * A review query names a thread, and the thread names the checkout: a phone never says which directory
 * to read. Whitespace-only changes are left out, as the desktop's review leaves them out by default. A
 * folder query lists folders by path prefix, as the desktop's own add-project field does. A thread
 * query reads a thread the phone may name without opening it, as a coordinator's tab does, one on a
 * paired computer from what that computer last published here. A history query reads older messages
 * of a thread from the same place. An
 * image query reads only an image the named reply links, as the desktop's previews of it do. An
 * archived query lists what the Archive settings page lists.
 */
async function answerQuery(host: MobileBridgeHost, query: MobileQuery, phone: PhoneView): Promise<unknown> {
  if (query.kind === "archived") return mobileArchivedThreads(host.state());
  if (query.kind === "thread" || query.kind === "history") {
    const read = (state: WorkspaceState) => query.kind === "thread" ? mobileThreadRead(state, query.taskId) : mobileThreadHistory(state, query.taskId, query.before);
    const remote = remoteMemberHolder(host.state(), query.taskId)?.state;
    if (remote) return read(remote) ?? Promise.reject(new Error(`No thread has the ID ${query.taskId}.`));
    if (!host.state().threads.some((thread) => thread.id === query.taskId)) throw new Error(`No thread has the ID ${query.taskId}.`);
    await host.hydrate?.(query.taskId);
    return read(host.state()) ?? Promise.reject(new Error(`No thread has the ID ${query.taskId}.`));
  }
  if (query.kind === "worktrees") return mobileWorktrees(host.state());
  if (query.kind === "find") return mobileFind((await threadWithHistory(host, query.taskId)).thread.messages, query.text);
  const reader = host.read;
  if (!reader) throw new Error("This computer cannot answer that.");
  if (query.kind === "directories") return reader.directories(query.prefix);
  if (query.kind === "listening") return reader.prepareDictation().then(() => ({}));
  if (query.kind === "transcribe") return { text: await reader.transcribeAudio(query.audio) };
  if (query.kind === "image") return linkedImage(host, reader, query);
  if (query.kind === "attachment") return sentImage(host, reader, query);
  if (query.kind === "file") return threadFile(host, reader, query);
  if (query.kind === "tool-input") return toolInput(host, query);
  if (query.kind === "subagent") return subagentLog(host, reader, query);
  if (query.kind === "workflow") return workflowSteps(host, query);
  if (query.kind === "terminal") return terminalLines(host, reader, query);
  if (query.kind === "page") return pageShot(host, reader, query);
  if (query.kind === "simulator") return reader.phoneShot(await reader.captureSimulator(query.udid, true), query.seen);
  if (query.kind === "simulators") return simulators(reader);
  if (query.kind === "commands") return composerCommands(host, reader, query.taskId, phone);
  if (query.kind === "branches" && query.taskId === undefined) {
    const draft = phoneSight(host.state(), { open: null, draft: phone.draft });
    const project = draft.projects.find((item) => item.id === draft.draftProjectId);
    return project?.workspaceId ? reader.branches(project.workspaceId) : Promise.reject(new Error(MOBILE_NO_CHECKOUT));
  }
  const state = host.state();
  const thread = state.threads.find((item) => item.id === query.taskId);
  if (!thread) throw new Error(`No thread has the ID ${query.taskId}.`);
  const workspaceId = threadWorkspaceId(state, thread);
  if (!workspaceId) throw new Error(MOBILE_NO_CHECKOUT);
  if (query.kind === "branches") return reader.branches(workspaceId);
  if (query.kind === "commits") return reader.commits(workspaceId, query.hashes);
  if (query.kind === "pull-request") return reader.pullRequest(workspaceId);
  if (query.kind === "diff-summary") return reader.diffSummary(workspaceId, query.range, !query.spacing);
  return reader.diffPatch(workspaceId, query.range, query.path, query.previousPath, !query.spacing);
}

/** What a phone is told for a paired computer's thread in no project, whose projectless checkout only that computer can name. */
export const MOBILE_NO_COMMANDS = "That computer does not say what this thread's commands are.";

/**
 * The "/" menu the desktop's composer would show: the engine's commands in the thread's checkout, read
 * on the computer holding it, or in the draft's project. One in no project reads the projectless checkout.
 */
async function composerCommands(host: MobileBridgeHost, reader: MobileBridgeReader, taskId: string | undefined, phone: PhoneView): Promise<CommandDiscoveryResult> {
  const state = host.state();
  const draft = phoneSight(state, { open: null, draft: phone.draft });
  const remote = taskId === undefined ? undefined : remoteMemberHolder(state, taskId)?.state;
  const holder = remote ?? state;
  const thread = taskId === undefined ? undefined : holder.threads.find((item) => item.id === taskId);
  if (taskId !== undefined && !thread) throw new Error(`No thread has the ID ${taskId}.`);
  const engine = thread?.engine ?? draft.draftEngine;
  const workspaceId = thread
    ? threadWorkspaceId(holder, thread)
    : state.projects.find((project) => project.id === draft.draftProjectId)?.workspaceId;
  if (workspaceId) return reader.commands(workspaceId, engine);
  if (remote) return { status: "error", message: MOBILE_NO_COMMANDS };
  return reader.commands((await reader.projectlessWorkspace()).id, engine);
}

let images: Promise<typeof import("../application/message-images.js")> | undefined;

/** An image in a reply of a thread on a paired computer is read there, from that computer's checkout. */
async function linkedImage(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "image" }>) {
  const { state, thread } = await threadWithHistory(host, query.taskId);
  const message = thread.messages.find((item) => item.id === query.messageId);
  const file = messageImagePath(query.href);
  const { messageImages } = await (images ??= import("../application/message-images.js"));
  if (message?.kind !== "assistant" || !file || !messageImages(message.text).some((image) => image.path === file)) throw new Error("That reply links no such image.");
  return reader.readMessageImage(file, threadWorkspaceRoot(state, thread) ?? "", message.id, query.preview === true, thread.id);
}

/** A thread, here or on a paired computer, with its transcript read, and the state of the computer holding it. */
async function threadWithHistory(host: MobileBridgeHost, taskId: string): Promise<{ state: WorkspaceState; thread: Thread; remote: boolean }> {
  const holder = () => remoteMemberHolder(host.state(), taskId)?.state;
  const remote = holder() !== undefined;
  if (!remote && !host.state().threads.some((thread) => thread.id === taskId)) throw new Error(`No thread has the ID ${taskId}.`);
  if (!remote) await host.hydrate?.(taskId);
  const state = holder() ?? host.state();
  const thread = state.threads.find((item) => item.id === taskId);
  if (!thread) throw new Error(`No thread has the ID ${taskId}.`);
  return { state, thread, remote };
}

async function sentImage(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "attachment" }>) {
  const { thread } = await threadWithHistory(host, query.taskId);
  const file = thread.messages.find((item) => item.id === query.messageId)?.attachments?.[query.index];
  if (!file) throw new Error("That message carries no such image.");
  return reader.readSentImage(file, query.preview === true, thread.id);
}

export const MOBILE_FILE_ELSEWHERE = "That file is on another computer. Open it there.";

/** The computer holding a shell in the dock of a thread a phone reaches, or null for one in no such dock. */
function reachedTerminal(state: WorkspaceState, terminalId: string): { computerId?: string } | null {
  const holder = terminalHolder(state, terminalId);
  const owner = ownerOfTerminal(holder?.state ?? state, terminalId);
  return owner !== undefined && phoneReachesThread(state, owner) ? { computerId: holder?.id } : null;
}

async function terminalLines(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "terminal" }>) {
  const reached = reachedTerminal(host.state(), query.terminalId);
  return reached && reader.terminalPage(query.terminalId, { ...(query.seen ? { seen: query.seen } : {}), ...(query.fit ? { fit: query.fit } : {}) }, reached.computerId);
}

/** Whether words name a file by its whole path, rather than as the start or the end of another's. */
function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    if (!/[\w./~-]$/.test(text.slice(Math.max(0, at - 1), at)) && !/^(?:[\w/-]|\.\w)/.test(text.slice(at + path.length, at + path.length + 2))) return true;
  }
  return false;
}

/** Only a file the thread's own messages name is read from outside its folders. */
async function threadFile(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "file" }>) {
  const { state, thread, remote } = await threadWithHistory(host, query.taskId);
  if (remote) throw new Error(MOBILE_FILE_ELSEWHERE);
  const named = thread.messages.some((message) => message.kind === "assistant" ? namesPath(message.text, query.path) : message.files?.some((file) => file.path === query.path));
  return reader.readFile(threadFileRoots(state, thread), query.path, named);
}

async function toolInput(host: MobileBridgeHost, query: Extract<MobileQuery, { kind: "tool-input" }>) {
  const { thread } = await threadWithHistory(host, query.taskId);
  const message = thread.messages[query.index];
  if (message?.kind !== "tool" || message.at !== query.at) throw new Error("That step is no longer in the thread.");
  return { text: message.detail ?? "" };
}

/** A thread, and the state of the computer holding it. Its background work is known without reading its transcript. */
function threadHolder(host: MobileBridgeHost, taskId: string): { state: WorkspaceState; remote: boolean } {
  const remote = remoteMemberHolder(host.state(), taskId)?.state;
  const state = remote ?? host.state();
  if (!state.threads.some((thread) => thread.id === taskId)) throw new Error(`No thread has the ID ${taskId}.`);
  return { state, remote: remote !== undefined };
}

/** The stored part of a paired computer's log stays there, so only what it has reported here is read. */
async function subagentLog(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "subagent" }>) {
  const { remote } = threadHolder(host, query.taskId);
  const stored = remote ? [] : await reader.loadSubagentActivity(query.taskId, query.id);
  const subagent = threadHolder(host, query.taskId).state.subagents[query.taskId]?.find((item) => item.id === query.id);
  if (!subagent) throw new Error("That subagent is no longer in the thread.");
  return subagentRead(subagent, wholeActivity(stored, subagent.activity), query.limit, query.seen);
}

function workflowSteps(host: MobileBridgeHost, query: Extract<MobileQuery, { kind: "workflow" }>) {
  const workflow = threadHolder(host, query.taskId).state.workflows[query.taskId]?.find((item) => item.id === query.id);
  if (!workflow) throw new Error("That workflow is no longer in the thread.");
  return workflowRead(workflow, Date.now(), query.agent);
}

/** How long a page still loading may take before it is drawn as it stands. */
const PAGE_SETTLE_MS = 400;

async function pageShot(host: MobileBridgeHost, reader: MobileBridgeReader, query: Extract<MobileQuery, { kind: "page" }>) {
  const owner = ownerOfBrowserTab(host.state(), query.tabId);
  if (!owner) return null;
  const { activeRuns, sideChats } = host.state();
  const running = activeRuns[owner] !== undefined || sideChats.some((chat) => chat.sourceThreadId === owner && activeRuns[chat.id] !== undefined);
  await reader.fitBrowserPage(query.tabId, running ? undefined : query.fit);
  const shot = await reader.captureBrowserPage(query.tabId, false, PAGE_SETTLE_MS, undefined, true);
  return shot && reader.phoneShot(shot, query.seen);
}

async function simulators(reader: MobileBridgeReader): Promise<MobileSimulators> {
  const { availability, devices } = await reader.listSimulators();
  return {
    devices: devices.map(({ udid, name, runtime, state }) => ({ udid, name, runtime, running: state === "booted" })),
    ...(availability.status === "unsupported" ? { refusal: availability.reason } : {}),
  };
}

/**
 * A phone's edit takes a queued message's words back to its own composer, so the computer's composer
 * never holds them: the message leaves the queue of whichever computer holds the thread, as a paired
 * computer's edit takes it, or the phone is told why it cannot.
 */
function editedQueued(state: WorkspaceState, command: Extract<AppCommand, { type: "task.edit-queued" }>): { drop: AppCommand; taskId: string; text: string } | { refusal: string } {
  const taskId = command.taskId;
  if (taskId === undefined) return { refusal: QUEUED_SENT };
  const remote = remoteMemberHolder(state, taskId);
  if (remote && !saysQueuedGone(remote)) return { refusal: REMOTE_UNSUPPORTED };
  const holder = remote?.state ?? state;
  const edit = editableQueued(holder.queuedMessages[taskId] ?? [], command.messageId);
  if ("refusal" in edit) return edit;
  if (drainingQueued(holder, taskId, edit.message.id)) return { refusal: QUEUED_SENT };
  if (!phoneEditsQueued(edit.message)) return { refusal: MOBILE_QUEUED_NOT_WORDS };
  return { drop: { type: "task.drop-queued", taskId, messageId: command.messageId, ifWaiting: true }, taskId, text: edit.message.text };
}

/** How long a phone's edit waits for the computer holding the queue, well inside the relay's own deadline. */
export const MOBILE_EDIT_WAIT_MS = 5_000;
/** Kept back from the relay's deadline, so an edit's answer reaches the phone before the relay gives up on it. */
export const MOBILE_EDIT_MARGIN_MS = 1_500;

export const MOBILE_EDIT_TOO_LATE = "Your computer did not answer in time. Try again.";

export const MOBILE_EDIT_LATE = "That computer has not answered yet. If it takes the message out, its words wait in this computer's composer.";

/**
 * The phone hears the edit went through only once the computer holding the queue says the message
 * left it. A line that drops can still carry the drop minutes later, so a holder that has not
 * answered in time leaves the phone told so, and the words of a drop it takes later wait in this
 * computer's composer for the thread rather than being lost. Every answer is given before the
 * server stops waiting at `answerBy`, and one that reaches this window too late takes nothing out.
 */
async function answerEdit(host: MobileBridgeHost, command: Extract<AppCommand, { type: "task.edit-queued" }>, answerBy = Infinity): Promise<WorkspaceCommandResult> {
  const wait = Math.min(MOBILE_EDIT_WAIT_MS, answerBy - Date.now() - MOBILE_EDIT_MARGIN_MS);
  if (wait <= 0) return { ok: false, message: MOBILE_EDIT_TOO_LATE };
  const edited = editedQueued(host.state(), command);
  if ("refusal" in edited) return { ok: false, message: edited.refusal };
  const execution = host.execute(edited.drop);
  /** Acceptance can itself wait, behind a read of the thread's history, so the wait covers it too. */
  const outcome = (async () => {
    const accepted = await execution.accepted;
    return accepted.ok ? execution.completed : accepted;
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), wait); });
  const answer = await Promise.race([outcome, late]).finally(() => clearTimeout(timer));
  if (answer) return answer;
  const { taskId } = edited;
  void outcome.then((result) => {
    if (!result.ok) return;
    const typed = host.state().prompts[taskId] ?? "";
    host.execute({ type: "view.set-prompt", taskId, prompt: [edited.text, typed].filter(Boolean).join("\n\n") });
  });
  return { ok: false, message: MOBILE_EDIT_LATE };
}

/** What a phone is refused with when it sends a new thread no words and no pictures. */
export const MOBILE_NOTHING_TO_SEND = "Write a message to start the thread with.";

/** What a phone is refused with when the project it picked for a new thread was removed before the message arrived. */
export const MOBILE_PROJECT_GONE = "The project this was for is no longer on your computer. Pick another and send it again.";

/** How long a phone's answer waits for a thread it started to open, or a folder it added to be read. */
export const MOBILE_START_WAIT_MS = 5_000;

/** What one phone has on its screen. The window's own thread and draft are never read for it or moved by it. */
type PhoneView = {
  /** The thread it has open, or null on the draft of its next one. */
  open: string | null;
  /** Null until the phone picks something, and the window's own draft meanwhile. */
  draft: PhoneDraft | null;
  /** The draft's words from an app that sends them apart from the send. */
  prompt: string;
  /** The first message of a thread it started that is yet to open. */
  starting: { text: string } | null;
  /** Words of a start that failed after the phone was told it was on its way, which go back into its draft. */
  unsent: { id: string; text: string } | null;
  /** Counts each time its screen went elsewhere, so a thread that opens late takes only a screen still waiting for it. */
  moves: number;
};

/** Every phone's screen by device, so a phone that sleeps past its session wakes where it was. */
export type PhoneViews = {
  byDevice: Map<string, PhoneView>;
  /** `listed` once the bridge's own state names the session, after which leaving that list ends it. */
  sessions: Map<string, { deviceId: string; listed: boolean; since: number }>;
};

/** No phone on any screen yet, each with the draft it left here before. */
export function noPhoneViews(drafts: ReadonlyMap<string, PhoneDraft> = new Map()): PhoneViews {
  return { byDevice: new Map([...drafts].map(([deviceId, draft]) => [deviceId, phoneOnDraft(draft)])), sessions: new Map() };
}

function phoneOnDraft(draft: PhoneDraft | null): PhoneView {
  return { open: null, draft, prompt: "", starting: null, unsent: null, moves: 0 };
}

/** How long a session that asked for a view may go unnamed by the bridge's state before it is taken for gone. */
const UNLISTED_SESSION_MS = 60_000;

function phoneOf(views: PhoneViews, deviceId: string): PhoneView {
  let phone = views.byDevice.get(deviceId);
  if (!phone) views.byDevice.set(deviceId, phone = phoneOnDraft(null));
  return phone;
}

/**
 * The workspace as one phone looks at it: its own thread open, or its own draft. A thread a paired
 * computer holds is read from that computer's mirror, as the window reads one it has selected.
 */
function phoneSight(state: WorkspaceState, phone: Pick<PhoneView, "open" | "draft">): WorkspaceState {
  const remote = phone.open === null ? null : remoteMemberHolder(state, phone.open);
  const open = remote || !state.threads.some((thread) => thread.id === phone.open) ? null : phone.open;
  const computers = remote
    ? { ...state.computers, active: remote.id, paired: state.computers.paired.map((computer) => computer.id === remote.id && computer.state ? { ...computer, state: { ...computer.state, currentId: phone.open } } : computer) }
    : state.computers.active === null ? state.computers : { ...state.computers, active: null };
  /** A phone that has picked nothing starts where the window's draft would, less the placement and part that draft was given. */
  const draft = phone.draft ?? { draftBranch: null, draftWorktree: false, draftWorktreeId: null, draftRole: null };
  const same = computers === state.computers && open === state.currentId
    && PHONE_DRAFT_FIELDS.every((field) => !(field in draft) || draft[field as keyof typeof draft] === state[field]);
  return same ? state : { ...state, ...draft, currentId: open, computers };
}

/** A thread a phone had open that is gone leaves it on its draft. */
function viewFor(state: WorkspaceState, phone: PhoneView, at: number): MobileView {
  if (phone.open !== null && !phoneReachesThread(state, phone.open)) phone.open = null;
  return projectMobileView(state, at, { shown: phoneSight(state, phone), ...(phone.starting ? { starting: phone.starting.text } : {}), ...(phone.unsent ? { unsent: phone.unsent } : {}) });
}

/**
 * A phone's choice for its next thread, decided as the window's own draft decides it: the command
 * runs against that phone's draft alone, and only what it made of the draft is kept.
 */
function drafted(state: WorkspaceState, phone: PhoneView, command: AppCommand): WorkspaceCommandResult {
  const draft = phoneSight(state, { open: null, draft: phone.draft });
  const transition = reduce(draft.currentId === null ? draft : { ...draft, currentId: null }, command);
  if (transition.result && !transition.result.ok) return transition.result;
  if (transition.state.actionError && transition.state.actionError !== state.actionError) return { ok: false, message: transition.state.actionError };
  phone.draft = Object.fromEntries(PHONE_DRAFT_FIELDS.map((field) => [field, transition.state[field]])) as PhoneDraft;
  return { ok: true };
}

/** Whether a phone's command names no thread and so is asked of its draft. A checkout is deleted by its own id, whatever is open. */
function forDraft(command: AppCommand): boolean {
  return commandTakesThread(command.type) && command.type !== "worktree.delete" && (command as { taskId?: string }).taskId === undefined;
}

function within<T>(work: Promise<T>, wait: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, wait)); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** How long an answer may wait on work the computer is doing, kept back from the relay's own deadline. */
function patience(request: MobileRequest): number {
  return Math.min(MOBILE_START_WAIT_MS, (request.answerBy ?? Infinity) - Date.now() - MOBILE_EDIT_MARGIN_MS);
}

/**
 * A phone's new thread starts from one command: its words, its pictures, and where and as what its own
 * draft says, whatever the window has open. The phone's screen follows the thread once it opens,
 * unless the phone has gone elsewhere meanwhile, and a start refused in time is answered as refused,
 * so the phone keeps the words.
 */
async function startThread(host: MobileBridgeHost, phone: PhoneView, request: MobileRequest, command: Extract<AppCommand, { type: "task.send" | "attachments.send" }>): Promise<WorkspaceCommandResult> {
  const text = command.text ?? phone.prompt;
  if (!text.trim() && command.type === "task.send") return { ok: false, message: MOBILE_NOTHING_TO_SEND };
  const draft = phoneSight(host.state(), { open: null, draft: phone.draft });
  if (draft.draftProjectId && !draft.projects.some((project) => project.id === draft.draftProjectId)) return { ok: false, message: MOBILE_PROJECT_GONE };
  const start: ThreadStart = {
    ...(draft.draftProjectId ? { project: draft.draftProjectId } : {}),
    ...(draft.draftWorktreeId ? { worktreeId: draft.draftWorktreeId } : draft.draftWorktree ? { worktree: true } : {}),
    ...(draft.draftBranch ? { branch: draft.draftBranch } : {}),
    engine: draft.draftEngine,
    model: draft.draftModel,
    effort: draft.draftEffort,
    policy: draft.draftPolicy,
    fastMode: draft.draftFastMode,
    ...(draft.draftRole ? { role: draft.draftRole } : {}),
  };
  const execution = host.execute(command.type === "task.send"
    ? { type: "task.send", text, typed: true, ...start, ...placeOf(command) }
    : { type: "attachments.send", attachments: command.attachments, ...(command.files ? { files: command.files } : {}), ...(command.annotations ? { annotations: command.annotations } : {}), text, start });
  const accepted = await execution.accepted;
  if (!accepted.ok) return accepted;
  const following = phone.open === null;
  const starting = { text };
  const move = ++phone.moves;
  phone.starting = starting;
  phone.prompt = "";
  host.refresh();
  let answered = false;
  const settle = (result: WorkspaceCommandResult) => {
    if (phone.starting === starting) phone.starting = null;
    if (!result.ok && answered) phone.unsent = { id: request.requestId, text };
    if (result.ok && result.taskId !== undefined && following && phone.moves === move) {
      phone.open = result.taskId;
      /** The placement is spent on the thread it started, as the window's draft spends its own. */
      if (phone.draft) phone.draft = { ...phone.draft, draftBranch: null, draftWorktree: false, draftWorktreeId: null, draftRole: null };
    }
    host.refresh();
    return result;
  };
  const outcome = execution.completed.then(settle);
  const result = await within(outcome, patience(request));
  answered = true;
  return result ?? { ok: true };
}

/** Where a send itself says its thread starts, which outranks the draft. */
function placeOf(command: Extract<AppCommand, { type: "task.send" }>): ThreadStart {
  return {
    ...(command.project === undefined ? {} : { project: command.project }),
    ...(command.worktree === undefined ? {} : { worktree: command.worktree }),
    ...(command.worktreeId === undefined ? {} : { worktreeId: command.worktreeId }),
  };
}

/**
 * A phone opening a thread: it goes on that phone's screen alone, with its transcript loaded and what
 * it had to say read. One a paired computer holds opens only while that computer's line is up, as the window's does.
 */
async function openThread(host: MobileBridgeHost, phone: PhoneView, taskId: string): Promise<WorkspaceCommandResult> {
  const remote = remoteMemberHolder(host.state(), taskId);
  const reached = remote ? reduce(host.state(), { type: "task.select", taskId }).result : undefined;
  if (reached && !reached.ok) return reached;
  phone.open = taskId;
  phone.moves += 1;
  if (!remote) {
    await host.hydrate?.(taskId);
    await host.dispatch({ type: "task.seen", taskId });
  }
  return { ok: true };
}

/**
 * A folder a phone adds becomes the project its next thread starts in. The window stays where it is,
 * so the project is added without the draft the window would open in it.
 */
async function addProject(host: MobileBridgeHost, phone: PhoneView, request: MobileRequest, command: Extract<AppCommand, { type: "project.add" }>): Promise<WorkspaceCommandResult> {
  const before = host.state().projects;
  const { start: _window, ...add } = command;
  const execution = host.execute(add);
  const accepted = await execution.accepted;
  if (!accepted.ok) return accepted;
  const added = await within(execution.completed, patience(request));
  if (added && !added.ok) return added;
  const projects = host.state().projects;
  const project = projects.find((item) => !before.some((known) => known.id === item.id)) ?? projects.find((item) => item.root === command.root);
  if (!project) return { ok: true };
  phone.open = null;
  phone.moves += 1;
  return drafted(host.state(), phone, { type: "task.new", projectId: project.id });
}

/** A phone's images leave its composer at once, so a send to a thread carries its words, even none. */
function threadCommand(command: AppCommand): AppCommand {
  if (command.type === "task.send") return command.text === undefined ? command : { ...command, typed: true };
  if (command.type === "attachments.send") return command.text === undefined ? { ...command, text: "" } : command;
  return command;
}

/** Which phone a request is from. One from a session the bridge's state has yet to name still says its device. */
function deviceOf(state: WorkspaceState, request: MobileRequest): string {
  return request.deviceId ?? state.remote.sessions.find((session) => session.id === request.sessionId)?.deviceId ?? request.sessionId;
}

/**
 * What a phone's command does. A command naming a thread runs as the window's own would. One naming
 * none is asked of that phone's own screen: which thread it has open, and how its next one starts.
 */
async function answerCommand(host: MobileBridgeHost, phone: PhoneView, request: MobileRequest, command: AppCommand): Promise<WorkspaceCommandResult> {
  const taskId = "taskId" in command ? command.taskId : undefined;
  phone.unsent = null;
  if (taskId !== undefined && !phoneReachesThread(host.state(), taskId)) return { ok: false, message: `No thread has the ID ${taskId}.` };
  if ("terminalId" in command && !reachedTerminal(host.state(), command.terminalId)) return { ok: false, message: MOBILE_NO_TERMINAL };
  if (command.type === "task.edit-queued") return answerEdit(host, command, request.answerBy);
  if (command.type === "task.select") return openThread(host, phone, command.taskId);
  if (command.type === "task.new") {
    const result = drafted(host.state(), phone, command);
    if (result.ok) {
      phone.open = null;
      phone.moves += 1;
    }
    return result;
  }
  if (command.type === "project.add" && command.start) return addProject(host, phone, request, command);
  if (taskId === undefined && (command.type === "task.send" || command.type === "attachments.send")) return startThread(host, phone, request, command);
  if (command.type === "view.set-prompt" && taskId === undefined) {
    phone.prompt = command.prompt;
    return { ok: true };
  }
  if (forDraft(command)) return drafted(host.state(), phone, command);
  const before = host.state();
  const execution = host.execute(threadCommand(command));
  const accepted = execution.accepted instanceof Promise ? await execution.accepted : execution.accepted;
  /** A fork opens in the window, and on the phone that asked for it from the thread it has open. */
  const forked = host.state().currentId;
  if (accepted.ok && command.type === "task.fork" && phone.open === taskId && forked && !before.threads.some((thread) => thread.id === forked)) {
    phone.open = forked;
    phone.moves += 1;
  }
  return accepted;
}

/**
 * Each phone reads a projection of runtime state and writes through the shared command path.
 * Commands are validated at this boundary before reaching the reducer.
 */
export async function answerMobileRequest(host: MobileBridgeHost, request: MobileRequest): Promise<MobileResponse> {
  const requestId = request.requestId;
  const ok = (result: unknown): MobileResponse => ({ type: "mobile.response", requestId, ok: true, result });
  const failed = (message: string): MobileResponse => ({ type: "mobile.response", requestId, ok: false, message });
  try {
    const deviceId = deviceOf(host.state(), request);
    const phone = phoneOf(host.phones, deviceId);
    if (request.op === "snapshot") {
      if (!host.phones.sessions.has(request.sessionId)) host.phones.sessions.set(request.sessionId, { deviceId, listed: false, since: Date.now() });
      host.refresh();
      return ok(viewFor(host.state(), phone, Date.now()));
    }
    if (request.op === "query") {
      if (!isMobileQuery(request.query)) return failed(MOBILE_REFUSED);
      return ok(await answerQuery(host, request.query, phone));
    }
    /** What a phone may send, and then every field as the window's own checks read it. */
    if (!isPhoneCommand(request.command) || !isWorkspaceViewInput(request.command)) return failed(MOBILE_REFUSED);
    const result = await answerCommand(host, phone, request, request.command);
    host.refresh();
    if (!result.ok) return failed(result.message);
    return ok(viewFor(host.state(), phone, Date.now()));
  } catch (error) {
    return failed(errorMessage(error));
  }
}

/** The sessions to publish to: those the bridge's state names, and one that asked for a view before it was named. */
function trackSessions(views: PhoneViews, state: WorkspaceState, at: number) {
  const listed = new Set<string>();
  for (const session of state.remote.sessions) {
    if (session.kind !== "phone") continue;
    listed.add(session.id);
    views.sessions.set(session.id, { deviceId: session.deviceId, listed: true, since: at });
  }
  for (const [id, session] of views.sessions) {
    if (listed.has(id) || (!session.listed && at - session.since < UNLISTED_SESSION_MS)) continue;
    views.sessions.delete(id);
  }
}

/** What each phone's session is now shown. A view is read when it is asked for, from the state as it then stands. */
export function nextMobileViews(views: PhoneViews, state: () => WorkspaceState): { sessionId: string; view: () => MobileView }[] {
  trackSessions(views, state(), Date.now());
  return [...views.sessions].map(([sessionId, session]) => {
    const phone = phoneOf(views, session.deviceId);
    return { sessionId, view: () => viewFor(state(), phone, Date.now()) };
  });
}

/**
 * The threads a phone is reading that this change gave something new to read: what a run found or how
 * it ended is read at once by a phone showing it, as by the window showing it.
 */
export function seenOnPhones(views: PhoneViews, previous: WorkspaceState, next: WorkspaceState): string[] {
  if (previous.threads === next.threads || !views.sessions.size) return [];
  const live = new Set(next.remote.sessions.filter((session) => session.kind === "phone" && session.connection === "live").map((session) => session.deviceId));
  const seen = new Set<string>();
  for (const [deviceId, phone] of views.byDevice) {
    if (phone.open === null || !live.has(deviceId)) continue;
    const thread = next.threads.find((item) => item.id === phone.open);
    if (!thread || thread === previous.threads.find((item) => item.id === phone.open)) continue;
    if (thread.outcomeUnread || newestUnreadFinding(thread)) seen.add(thread.id);
  }
  return [...seen];
}

/** The settings the bridge keeps in main, which is where the socket, the tokens and Tailscale live. */
export type RemoteEffect = Extract<WorkspaceEffect, { type: `remote.${string}` }>;

/** Each one answers with the whole bridge state, so the reducer never infers what a change did to it. */
async function runRemoteEffect(effect: RemoteEffect, desktop: RuntimeDesktop): Promise<MobileServerState> {
  switch (effect.type) {
    case "remote.set-enabled": return desktop.setMobileEnabled(effect.enabled);
    /** The offer the QR draws is read back from the bridge state, which is all settings draws. */
    case "remote.create-pairing-code": return desktop.createMobilePairingCode().then(() => desktop.mobileState());
    case "remote.revoke-device": return desktop.revokeMobileDevice(effect.deviceId);
    case "remote.refresh": return desktop.refreshTailscale();
  }
}

/** What main pushes about the bridge, and the phone messages it forwards for the window to answer. */
function subscribeToMobile(host: RuntimeSubscriptionHost, desktop: RuntimeDesktop): () => void {
  void desktop.mobileState()
    .then((remote) => host.dispatch({ type: "remote.changed", remote }))
    .catch((error) => host.dispatch({ type: "action.failed", message: errorMessage(error) }));
  const stopWatching = desktop.onMobileState((remote) => void host.dispatch({ type: "remote.changed", remote }));
  /** A request is read as a stranger's even across the preload, so a malformed one is never answered. */
  const answering: MobileBridgeHost = { state: host.state, dispatch: host.dispatch, execute: host.execute, hydrate: host.hydrate, read: desktop, phones: host.phones, refresh: host.refreshPhones };
  const stopAnswering = desktop.onMobileRequest((request) => {
    if (!isMobileRequest(request)) return;
    void answerMobileRequest(answering, request).then((response) => desktop.answerMobileRequest(response));
  });
  return () => {
    stopWatching();
    stopAnswering();
  };
}

/** The bridge's own settings, each of which answers with the whole of what the bridge is doing. */
const changeBridge = async (effect: RemoteEffect, { dispatch, desktop }: EffectHost) => {
  try {
    await dispatch({ type: "remote.changed", remote: await runRemoteEffect(effect, desktop) });
  } catch (error) {
    await dispatch({ type: "action.failed", message: errorMessage(error) });
  }
};

export const mobileHost = {
  effects: {
    "remote.set-enabled": changeBridge,
    "remote.create-pairing-code": changeBridge,
    "remote.revoke-device": changeBridge,
    "remote.refresh": changeBridge,
  } satisfies Partial<EffectHandlers>,
  subscribe: (host) => subscribeToMobile(host, host.desktop),
} satisfies HostModule;
