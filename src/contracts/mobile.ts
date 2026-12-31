import type { PendingQuestion } from "../domain/agent-question.js";
import type { AppCommand } from "./commands.js";
import { isPhonePush, type MobilePairingOffer, type MobileServerState, type PhonePush } from "../domain/mobile.js";
import type { AgentEngine, AgentModel, EngineAccess, EngineId } from "../domain/agent-engine.js";
import type { AgentEffort, ExecutionPolicy } from "../domain/run.js";
import { isDiffRange, type DiffRange } from "../domain/diff.js";
import { isDictationAudio } from "../domain/dictation.js";
import type { ThemeMode } from "../domain/theme.js";
import type { ThreadOutcome } from "../domain/thread-run.js";
import type { TaskMessageKind } from "./threads.js";
import type { ToolFamily } from "../domain/tool-call.js";
import type { DiffPatchResult, DiffSummaryResult } from "./ipc.js";
import type { ThreadRole } from "../domain/thread-role.js";
import { isCount, isRecord, isString, MAX_PATH_LENGTH } from "./phone-commands.js";
import { isPhoneCommand, type PhoneCommandType } from "./workspace-view-input.js";
import type { MobileBrief, MobileCoordination, MobileMember, MobilePlace } from "./mobile-coordination.js";
import type { MobileSettings } from "./mobile-settings.js";
import { isMobilePanelQuery, type MobileAutomation, type MobileBeside, type MobileContext, type MobileDock, type MobileGoal, type MobileOffers, type MobilePanelQuery, type MobilePullRequest } from "./mobile-panels.js";

/**
 * The commands a paired phone may dispatch. The phone is the user on a small screen, not an agent, so
 * it gets the whole app: every thread and what it runs as, the terminals, pages and simulators beside
 * it, and the computer's own upkeep. A command about a panel names the thread the phone has open, since
 * what it opens moves nothing on the desktop. It gets nothing that only works in front of the computer:
 * windows and shortcuts, handing a checkout to another application, macOS permissions, the Mac's
 * clipboard, and a browser's cookies.
 */
export type MobileCommand = Extract<AppCommand, { type: PhoneCommandType }>;

/** A whole number: a count, an index or a rounded share. The phone reads it as an integer where a plain `number` is a `Double`. */
export type Count = number;

/**
 * One piece of software on the computer, the app or an engine: what it runs, where a newer one
 * stands, and the command that moves it on, which the phone sends back as it came.
 */
export type MobileUpkeepItem = {
  key: string;
  label: string;
  version: string | null;
  state: { text: string; tone?: "live" | "quiet" | "progress" | "offer" | "error" };
  action: { label: string; command: MobileCommand } | null;
  /** On the app's row while the computer installs it, which restarts the computer's side of the line. */
  installing?: true;
};

/** A thread's state as one row: what it is doing outranks what it last did. */
export type MobileRunStatus = "idle" | "running" | "stopped" | "awaiting-approval";

export type MobileThreadEntry = {
  id: string;
  title: string;
  /** Which folder the thread is in, and what it is called, for a list that is not grouped by folder. Null in no project. */
  projectId: string | null;
  projectName: string | null;
  /** A coordinator's speaks for the threads under it too, which are reached through it: one waiting on an approval is its own. */
  status: MobileRunStatus;
  lastActivityAt: number;
  /** Whether the thread still carries the dot. */
  unread: boolean;
  /** The verdict its last run left, once it has settled. */
  outcome?: ThreadOutcome;
  /**
   * The row's second line, as the desktop's row says it: what waits on the user from it and the
   * threads under it, else the newest thing a run found that the user has not seen.
   */
  headline?: string;
  /** Set when something besides an approval waits on the user from it or a thread under it, which marks the row as one does. */
  waiting?: true;
  /** Whether Dismiss files anything away from the row, by the desktop's own rule. */
  attention: boolean;
  /** Whether the user pinned it, on a row that can be: one under a coordinator is not. Absent from older desktops, which cannot pin. */
  pinned?: boolean;
  /** Set on a Priority row, which Snooze takes out of the list for a while. Absent from older desktops. */
  snoozable?: true;
  /** When a snoozed thread comes back, which Unsnooze brings forward. Absent from older desktops. */
  snoozedUntil?: number;
  /** Set on a coordinator, which `task.set-coordinator` moves a thread under. Absent from older desktops. */
  coordinator?: true;
  /**
   * The coordinator on another computer it works under, whose row speaks for it: a phone listing both
   * computers draws only that row. Absent from older desktops.
   */
  lead?: string;
};

/**
 * The list ranked by what wants the user, as the desktop's activity sidebar ranks it. Pinned rows lead
 * `threads`, each marked `pinned`, so a phone from before pins still lists them; a newer one draws them
 * in a section of their own.
 */
export type MobileActivity = {
  priority: MobileThreadEntry[];
  running: MobileThreadEntry[];
  threads: MobileThreadEntry[];
  snoozed: MobileThreadEntry[];
};

/** The list, grouped the way the sidebar groups it. `projectId` is null for threads in no project. */
export type MobileProjectGroup = {
  projectId: string | null;
  name: string;
  threads: MobileThreadEntry[];
};

export type MobileMessage = {
  kind: TaskMessageKind;
  text: string;
  origin?: string;
  at: number;
  /** What a tool call did, in one line, as the desktop's transcript reads it. Tool messages only. */
  call?: MobileToolCall;
  /** How many images the message carried. */
  images?: Count;
  /** Set on a message that carried images, asked for by this ID with an "attachment" query, or a reply that may link them, with an "image" one. */
  id?: string;
  /** What else the message carried: files it named, passages it quoted, and blocks pasted into it. */
  files?: MobileMessageFile[];
  quotes?: MobileQuote[];
  pastes?: string[];
  /** Set on a coordinator's news of the threads under it. Absent from older desktops. */
  update?: true;
};

/** A file or folder a message named, by where it is on the computer. */
export type MobileMessageFile = { name: string; path: string; folder?: true };

/** A passage a message quoted, clipped, with what the user wrote about it. */
export type MobileQuote = { quote: string; note: string };

/** A tool call as a row reads it: its label, the argument that tells it from the next, and its family's glyph. */
export type MobileToolCall = { family: ToolFamily; label: string; argument: string; sigil?: string; verb?: true };

/**
 * Work the open thread's session keeps going beside its conversation: a subagent, a shell or
 * monitor, or a workflow. `live` is whether it is still going; `stoppable` whether Stop applies,
 * which sends `run.stop-process` with its id.
 */
export type MobileBackgroundItem = {
  id: string;
  kind: "agent" | "shell" | "monitor" | "workflow";
  title: string;
  /** What it is doing now, or how it ended. */
  detail: string;
  status: "working" | "idle" | "completed" | "failed" | "stopped";
  live: boolean;
  stoppable: boolean;
  stopping?: true;
};

/**
 * The question a run is stopped on, with enough of its input to answer it. A coordinator's view
 * carries one a thread under it is stopped on when it has none of its own, as its Needs-you card
 * does, naming that thread in `from`.
 */
export type MobileApproval = {
  /** The thread whose run is stopped, which the answer goes to. */
  taskId: string;
  from?: string;
  approvalId: string;
  runId: string;
  title: string;
  description: string;
  toolName: string;
  detail: string;
};

/**
 * A choice a thread raised for the user, which `decision.answer` settles with an option's label or
 * the user's own words. A coordinator's view carries those of the threads under it, naming the
 * thread that asks in `from`.
 */
export type MobileDecision = {
  taskId: string;
  from?: string;
  id: string;
  question: string;
  context?: string;
  options: Array<{ label: string; description?: string; recommended?: true }>;
};

/**
 * A site an agent asked to open in the computer's browser, which `browser.decide` allows from then on
 * or blocks. A coordinator's view carries one a thread under it asked for, naming that thread in `from`.
 */
export type MobileSiteRequest = { taskId: string; from?: string; approvalId: string; url: string };

/** The open thread stopped because its computer ran short of memory. `resource.resume` picks it up once `cleanup` is "complete". */
export type MobileMemoryStop = { bytes: number; cleanup: "stopping" | "incomplete" | "complete" };

/** The paired computer an older desktop says a thread in `requests` is for. */
export type MobileElsewhere = { computer: string };

/**
 * A thread the open coordinator suggested, which `proposal.start` starts with its id and
 * `proposal.dismiss` turns down. Its prompt is cut to length, since the phone shows it only on
 * request. `starting` is set while its start is on its way.
 */
export type MobileSuggestion = {
  id: string;
  title: string;
  brief?: MobileBrief;
  prompt: string;
  starting?: true;
  /** Why the user's last start of it failed. */
  error?: string;
  /** The paired computer it runs on, when not on the desktop itself. */
  computer?: string;
  /** Older desktops only, in place of `computer`. */
  elsewhere?: MobileElsewhere;
};

/**
 * The open thread waiting out its account's usage limit. A session limit resumes on its own once it
 * lifts, which `limit.cancel` stops; a weekly one waits for `limit.resume`. `position` is its place in
 * its engine's line, counting from one.
 */
export type MobileLimitPause = { resetsAt: number; window: "session" | "weekly"; position: Count | null };

/** An archived thread as the phone's Archived list reads it, which `task.restore` puts back. */
export type MobileArchivedThread = { id: string; title: string; projectName: string | null; archivedAt: number; deletesAt: number };

export type MobileQueuedMessage = {
  id: string;
  text: string;
  origin?: string;
  /** Set while the message is on its way into the run, which takes its controls away. */
  steering?: boolean;
  /** Set on the user's own words alone, which `task.edit-queued` takes back to the phone. Absent from older desktops. */
  editable?: true;
};

/** Where a thread's runs happen, as the phone names it. */
export type MobileLocation =
  | { kind: "local" }
  | { kind: "creating" }
  | { kind: "releasing" }
  | { kind: "worktree"; name: string; threads: Count };

/** One of the project's other checkouts, which a thread can move into or a draft start in. */
export type MobileWorktreeChoice = {
  id: string;
  name: string;
  branch: string | null;
};

/** What the checkout holds against its baseline, as the desktop's session panel counts it. */
export type MobileChanges = {
  branch: string | null;
  files: Count;
  additions: Count;
  deletions: Count;
};

/** What the open thread is set to run as, which the phone can change like any other command. */
export type MobileThreadSettings = {
  /** A thread on a paired computer may run on an engine only a newer build knows. */
  engine: EngineId;
  /** Absent while the thread's engine has yet to name the model it runs on. */
  model?: AgentModel;
  effort: AgentEffort;
  /** Absent when connected to an older desktop. */
  fastMode?: boolean;
  policy: ExecutionPolicy;
  /** A coordinator, whose effort menu offers no effort that hands work to the engine's agents. */
  coordinating?: true;
};

/** A model an engine on the computer names for itself, carrying only what a phone's picker reads. */
export type MobileModel = { id: AgentModel; label: string; description: string; provider?: string; efforts: AgentEffort[] };

/**
 * What a phone knows of an engine on the computer: whether it runs, which models its installed
 * command runs, and the models it names for itself. An engine left out is ready on the models this
 * build ships knowing, which the vocabulary in its snapshot names.
 */
export type MobileEngine = { access: EngineAccess; models?: AgentModel[]; catalog?: MobileModel[] };

export type MobileEngines = Partial<Record<AgentEngine, MobileEngine>>;

export type MobileThreadView = {
  loading?: boolean;
  id: string;
  title: string;
  projectId: string | null;
  /** What the thread's folder is called, or null when it belongs to no project. */
  projectName: string | null;
  /** The checkout the thread works in, when it has one of its own. */
  worktreeId: string | null;
  messages: MobileMessage[];
  /** How many older messages the limit left out. */
  omitted: Count;
  /** The unfinished end of a streaming reply, which is not a message yet. */
  streamingTail: string | null;
  status: MobileRunStatus;
  approval: MobileApproval | null;
  question?: PendingQuestion | null;
  queued: MobileQueuedMessage[];
  settings: MobileThreadSettings;
  location: MobileLocation;
  /** The project's other checkouts, most recently used first. */
  worktrees: MobileWorktreeChoice[];
  /** Whether the thread may be moved now: it has a repository, and nothing is running in it. */
  canMove: boolean;
  /** Null while the checkout has not been read, or the thread has none. */
  changes: MobileChanges | null;
  /** Whether the thread works in a registered checkout, which is what a review is read from. */
  reviewable: boolean;
  /** The threads working under it, when the open thread is a coordinator; empty otherwise. Absent from older desktops. */
  members?: MobileMember[];
  /** Null on a thread that is no coordinator. Absent from older desktops. */
  coordination?: MobileCoordination | null;
  /** Null on a thread no coordinator handed anything. Absent from older desktops. */
  place?: MobilePlace | null;
  /** The part it plays beside other threads, null for none. Absent from older desktops. */
  role?: ThreadRole | null;
  /** Its workflows, processes and subagents, live ones first, a hundred at most. Absent from older desktops. */
  background?: MobileBackgroundItem[];
  /** The branch comparison the desktop has this thread's review on. */
  branchRange: Extract<DiffRange, { kind: "branches" }>;
  /** Decisions waiting on the user from it and, for a coordinator, the threads under it, oldest first. Absent from older desktops. */
  decisions?: MobileDecision[];
  /** The threads a coordinator suggested and the user has yet to start. Absent from older desktops. */
  suggestions?: MobileSuggestion[];
  /** Suggested threads for paired computers, which older desktops keep apart from the rest and newer ones leave empty. A phone offers Dismiss only where this is present. */
  requests?: MobileSuggestion[];
  /** Null unless a site waits on the user. Absent from older desktops. */
  site?: MobileSiteRequest | null;
  /** Null unless its computer stopped it for memory. Absent from older desktops. */
  memoryStop?: MobileMemoryStop | null;
  /** Null unless it waits out a usage limit. Absent from older desktops. */
  limit?: MobileLimitPause | null;
  /** The paired computer holding it, when it is a thread under a coordinator here that runs there. */
  computer?: string;
  /** On a coordinator, whether `coordination.stop-all` has anything to stop. Absent from older desktops. */
  stoppable?: boolean;
  /** What a run does in place of working, such as compacting or trying a request again. */
  activity?: string | null;
  /** Null until its engine reports it. Absent from older desktops. */
  context?: MobileContext | null;
  /** Absent from older desktops. */
  offers?: MobileOffers;
  /** Null unless it works toward one. Absent from older desktops. */
  goal?: MobileGoal | null;
  /** Null when its work is on none. Absent from older desktops. */
  pullRequest?: MobilePullRequest | null;
  /** Null when nothing is scheduled on it. Absent from older desktops. */
  automation?: MobileAutomation | null;
  /** Null on a side chat, which has no panels of its own. Absent from older desktops, which show theirs to the desktop alone. */
  dock?: MobileDock | null;
  /** The thread it was forked beside, on a side chat, which is gone once `side-chat.close` closes it. */
  beside?: MobileBeside | null;
};

/**
 * The thread the desktop is about to start: an empty composer pointed at a project. A thread exists
 * only once its first message is sent, so this is what stands in the open thread's place until then.
 */
export type MobileDraftView = {
  projectId: string | null;
  /** The folder the thread would start in, or null when it would belong to no project. */
  projectName: string | null;
  settings: MobileThreadSettings;
  /** Whether the first message makes the thread a checkout of its own. */
  worktree: boolean;
  /** The existing checkout the thread starts in, when the user picked one. */
  worktreeName: string | null;
  /** The project's checkouts a draft may start in. */
  worktrees: MobileWorktreeChoice[];
  /** Whether the project has a repository, which is what a checkout is cut from. */
  canWorktree: boolean;
  /** The branch it starts from. Absent when that is the one checked out. */
  branch?: string;
  /** The words of a first message sent from here whose thread has yet to start. Absent from older desktops. */
  starting?: string;
  /** The words of a first message whose thread failed to start after the phone was told it was on its way. */
  unsent?: { id: string; text: string };
};

/**
 * The desktop's theme as a phone can wear it: the family's dark and light faces, and which of them
 * the desktop is on. On "auto" the phone reads its own appearance, since it is on its own ground.
 */
export type MobileTheme = {
  dark: string;
  light: string;
  mode: ThemeMode;
};

/** One plan window as a phone draws it, its share already rounded. */
export type MobileUsageWindow = { id: string; label: string; share: Count | null; resetsAt: string | null };

/** An engine's plan as the Usage sheet lists it: its windows, or why the computer could not read them. */
export type MobileEngineUsage = { engine: AgentEngine; label: string; plan: string | null; windows: MobileUsageWindow[]; message?: string };

/** The windows the composer's model spends, and the warning over the composer once one runs low. */
export type MobileComposerUsage = {
  /** The fullest window's share. */
  share: Count;
  /** What the desktop composer's meter reads: the session and fullest week, or the fullest window alone. */
  meter: { span: string; share: Count }[];
  /** The windows the model spends, by id. */
  spends: string[];
  /** Null once dismissed, below the warning line, or while the thread waits out a limit. */
  warning: { key: string; share: Count; window: string; resetsAt: string | null } | null;
};

export type MobileUsage = { engines: MobileEngineUsage[]; composer: MobileComposerUsage | null };

/** Home's row, as the desktop's sidebar shows it. Opened, it is a thread like any other. */
export type MobileHome = {
  id: string;
  /** What needs the user, else how its threads stand. */
  line: string;
  /** Something of Home's or its threads' waits on the user. */
  asking: boolean;
  /** Home's own turn is going. */
  working: boolean;
  /** Home said something the user has not seen. */
  unread: boolean;
  /** How many of its threads are working. */
  running: Count;
  /** Always false. A phone app from when Home could start fresh still requires it. */
  undoable: false;
};

/**
 * What a phone sees: the thread list grouped by project, and the one conversation it has open. It is
 * the desktop's own derivation narrowed to a small screen, so the two can never disagree.
 */
export type MobileView = {
  groups: MobileProjectGroup[];
  activity: MobileActivity;
  theme: MobileTheme;
  /** The computer's engines, which say the models a thread or draft may pick. */
  engines: MobileEngines;
  /** The computer's app, then its engines. */
  upkeep: MobileUpkeepItem[];
  /** Whether this computer can turn a held recording into words now. */
  dictation: boolean;
  /** The plan limits of this computer's accounts. */
  usage: MobileUsage;
  /** How many threads are archived, which an "archived" query lists. Absent from older desktops. */
  archived?: Count;
  /** The computer's own settings. Absent from older desktops. */
  settings?: MobileSettings;
  /** Which no list above holds. Null before the computer has one, and absent from older desktops. */
  home?: MobileHome | null;
  /** The thread the phone has open, which is the thread the desktop has open. */
  thread: MobileThreadView | null;
  /** Where the desktop stands with no thread open. Null whenever `thread` is not. */
  draft: MobileDraftView | null;
  /**
   * What went wrong, as the desktop is also showing it. A phone is acknowledged the moment the
   * reducer decides, so a failure raised by the work that decision described arrives only here.
   */
  error: string | null;
};

/** Everything about the open thread but which thread it is, so a change can name only what moved. */
export type MobileThreadDelta = Partial<Omit<MobileThreadView, "id" | "messages">> & {
  /**
   * The transcript's end, when only its end moved: `dropped` messages leave the front as the window
   * slides, the first `kept` of the rest stay, and `messages` follow them. A message growing, a
   * message arriving and the oldest falling out of the window all cost only what is new.
   */
  spliced?: { dropped: Count; kept: Count; messages: MobileMessage[] };
  /** The whole transcript, when it did not simply move at its end. */
  messages?: MobileMessage[];
  /**
   * What a streaming reply added: everything past the first `from` characters of the tail the phone
   * holds. A tail that did not simply grow travels whole, as `streamingTail`.
   */
  tail?: { from: Count; text: string };
};

/** How the open thread moved: it went away, it is a thread the phone has never seen, or it changed. */
export type MobileThreadPatch =
  | { kind: "closed" }
  | { kind: "opened"; thread: MobileThreadView }
  | { kind: "changed"; id: string; delta: MobileThreadDelta };

/**
 * How the thread list moved, for a phone that takes it this way: the rows that changed or are new, and
 * every place a row stands, by thread id. The list repeats each row wherever it stands, so sent as
 * `groups` and `activity` it is by far the heaviest thing a phone is sent. Every row in `priority` is
 * snoozable, which `rows` leaves unsaid.
 */
export type MobileListPatch = {
  rows: MobileThreadEntry[];
  groups: { projectId: string | null; name: string; threads: string[] }[];
  priority: string[];
  running: string[];
  threads: string[];
  snoozed: string[];
};

/**
 * What changed between two views. The open thread is described three ways because they mean three
 * different things to a phone: it went away, it is a thread the phone has never seen, or it moved.
 */
export type MobilePatch = {
  groups?: MobileProjectGroup[];
  activity?: MobileActivity;
  /** In place of `groups` and `activity`. */
  list?: MobileListPatch;
  theme?: MobileTheme;
  engines?: MobileEngines;
  upkeep?: MobileUpkeepItem[];
  dictation?: boolean;
  usage?: MobileUsage;
  archived?: Count;
  settings?: MobileSettings;
  /** Present only when it moved. */
  home?: MobileHome | null;
  thread?: MobileThreadPatch;
  /** Present only when it moved, and null when a thread took its place. */
  draft?: MobileDraftView | null;
  /** Present only when it moved, because null is a value here rather than an absence. */
  error?: string | null;
};

/** Bumped when either side needs to know the other has a change, such as a field it now relies on. */
export const MOBILE_PROTOCOL_VERSION = 11;

/**
 * The oldest phone app this computer serves. Raised only when an older app would misread what the
 * computer now sends, or would send what it no longer reads: one turned away is told to update,
 * where one left running is wrong in silence.
 */
export const OLDEST_PHONE_PROTOCOL_VERSION = 8;

/** The first phone app that takes a large answer in parts, and the thread list as the rows that moved. */
export const LEAN_PHONE_PROTOCOL_VERSION = 10;

const MAX_DEVICE_NAME_LENGTH = 128;
const MAX_TOKEN_LENGTH = 512;

/**
 * What a phone reads that is content rather than state: a review's file list and one file's patch.
 * The thread names the checkout, so a phone never says which directory to read.
 */
export type MobileQuery =
  /** Changes in spacing alone are left out unless `spacing` is set, here and in the patches. */
  | { kind: "diff-summary"; taskId: string; range: DiffRange; spacing?: boolean }
  | { kind: "diff-patch"; taskId: string; range: DiffRange; path: string; previousPath?: string; spacing?: boolean }
  /** The folders on the computer whose paths start with `prefix`, for picking a project to add. */
  | { kind: "directories"; prefix: string }
  /** A thread's transcript without opening it, for one working under the open coordinator. */
  | { kind: "thread"; taskId: string }
  /** The page of a thread's messages just before index `before`, answered as {@link MobileThreadHistory}. */
  | { kind: "history"; taskId: string; before: Count }
  /** A held recording, base64 WAV of plain samples or IMA ADPCM, turned into words by this computer's speech model. Answers `{ text }`. */
  | { kind: "transcribe"; audio: string }
  /** The phone began recording, so this computer loads its speech model while it is spoken to. */
  | { kind: "listening" }
  /**
   * An image a reply links, named by the link's destination as written. Answers {@link MobileImageRead}:
   * the desktop's preview when `preview` is set, else the original.
   */
  | { kind: "image"; taskId: string; messageId: string; href: string; preview?: boolean }
  /** The archived threads, newest first, as {@link MobileArchivedThread} rows. */
  | { kind: "archived" }
  /**
   * What the "/" menu offers a thread, or the new thread's draft when `taskId` is absent: its engine's
   * slash commands and enabled skills in its checkout, read on the computer holding it. Answers a
   * `CommandDiscoveryResult`.
   */
  | { kind: "commands"; taskId?: string }
  | MobilePanelQuery;

export type MobileImageRead = { data: string; contentType: string };

/** What a {@link MobileQuery} of kind "diff-summary" answers. */
export type MobileDiffSummary = DiffSummaryResult;

/** What a {@link MobileQuery} of kind "diff-patch" answers. */
export type MobileDiffPatch = DiffPatchResult;

/** What a {@link MobileQuery} of kind "thread" answers: the thread as its own screen would read it. */
export type MobileThreadRead = { title: string; status: MobileRunStatus; messages: MobileMessage[]; omitted: Count; streamingTail: string | null };

/** What a {@link MobileQuery} of kind "history" answers: the messages from index `start` on, oldest first. */
export type MobileThreadHistory = { start: Count; messages: MobileMessage[] };

export function isMobileQuery(value: unknown): value is MobileQuery {
  if (isMobilePanelQuery(value)) return true;
  if (isRecord(value) && value.kind === "history") return isString(value.taskId) && Number.isSafeInteger(value.before) && (value.before as number) >= 0;
  if (isRecord(value) && value.kind === "directories") return typeof value.prefix === "string" && value.prefix.length <= MAX_PATH_LENGTH && !value.prefix.includes("\0");
  if (isRecord(value) && value.kind === "thread") return isString(value.taskId);
  if (isRecord(value) && (value.kind === "archived" || value.kind === "listening")) return true;
  if (isRecord(value) && value.kind === "commands") return value.taskId === undefined || isString(value.taskId);
  if (isRecord(value) && value.kind === "transcribe") return isDictationAudio(value.audio);
  if (isRecord(value) && value.kind === "image") return isString(value.taskId) && isString(value.messageId) && isString(value.href, MAX_PATH_LENGTH)
    && (value.preview === undefined || typeof value.preview === "boolean");
  if (!isRecord(value) || !isString(value.taskId) || !isDiffRange(value.range) || (value.spacing !== undefined && typeof value.spacing !== "boolean")) return false;
  if (value.kind === "diff-summary") return true;
  return value.kind === "diff-patch" && isString(value.path, MAX_PATH_LENGTH) && (value.previousPath === undefined || isString(value.previousPath, MAX_PATH_LENGTH));
}

/** Why the server refused. The phone shows the message; the code decides whether it retries. */
export type MobileErrorCode =
  | "version"
  | "unauthorized"
  | "expired-code"
  | "rate-limited"
  | "unreadable"
  | "internal";

/** The phone trading its one-time pairing code for a device token of its own. */
export type MobilePairRequest = {
  kind: "pair";
  version: number;
  /** The oldest computer the phone reads. Absent from apps that predate it. */
  oldestComputer?: number;
  code: string;
  /** What the phone calls itself, which is how settings lists it. */
  deviceName: string;
};

/**
 * The phone coming back with the token it already holds. `lastSequence` is the newest message it
 * saw, so a session that still knows what the phone held then sends what moved since instead of reloading.
 */
export type MobileResumeRequest = {
  kind: "resume";
  version: number;
  /** The oldest computer the phone reads. Absent from apps that predate it. */
  oldestComputer?: number;
  token: string;
  /** The session it was last on. A session the server no longer holds starts a new one. */
  sessionId?: string;
  lastSequence: Count;
};

/** One command on its way through the desktop's own reducer, answered by exactly one acknowledgement. */
type MobileCommandRequest = {
  kind: "command";
  requestId: string;
  command: MobileCommand;
};

/** One read, answered by exactly one {@link MobileAnswerMessage}. Never resent: a read that was lost is simply asked again. */
export type MobileQueryRequest = {
  kind: "query";
  requestId: string;
  query: MobileQuery;
};

type MobilePongMessage = { kind: "pong"; at: number };

/**
 * The phone asking whether the line still carries anything, which the Mac answers with a ping of
 * its own. A phone back from sleep cannot tell a live socket from a dead one any other way.
 */
type MobileProbeMessage = { kind: "ping"; at: number };

/**
 * Where this phone takes notices while the app is closed, or null once it no longer does. Sent only
 * to a computer whose snapshot says it takes one.
 */
type MobilePushTokenMessage = { kind: "push-token"; push: PhonePush | null };

/**
 * The phone wrote down the view it held at `sequence`, which it opens with at its next launch and
 * resumes from. Sent only to a computer whose snapshot names its protocol.
 */
type MobileSavedMessage = { kind: "saved"; sequence: Count };

/**
 * Some of a command or read too large to send whole, such as one carrying a photo, so what else the
 * phone has to say goes between its parts. The texts of one `id`, joined, are the message, and `at` is
 * how much of it came before: a phone whose line dropped carries on in the same session from the last
 * part it knows arrived. Sent only to a computer whose snapshot names its protocol.
 */
export type MobileUploadMessage = { kind: "part"; id: string; at: Count; text: string; last: boolean };

export type MobileClientMessage = MobilePairRequest | MobileResumeRequest | MobileCommandRequest | MobileQueryRequest | MobilePongMessage | MobileProbeMessage | MobilePushTokenMessage | MobileSavedMessage | MobileUploadMessage;

/**
 * Every message the server sends carries a sequence, counting from one within a session and never
 * repeating, so a phone can say what it has and be given only what it missed.
 */
type Sequenced = { sequence: Count };

type MobilePairedMessage = Sequenced & {
  kind: "paired";
  deviceId: string;
  deviceName: string;
  /** The long-lived token. It is sent once, here, and the Mac keeps only a hash of it. */
  token: string;
};

type MobileSnapshotMessage = Sequenced & {
  kind: "snapshot";
  sessionId: string;
  view: MobileView;
  /** Which running server this is. A new one has forgotten what it ran, so what was sent before is not sent again. */
  instance?: string;
  /** What this build calls its engines, modes, models and efforts, for a phone app not built beside it. Absent from older desktops. */
  vocabulary?: MobileVocabulary;
  /** What this computer calls itself, which a phone paired with several tells them apart by. */
  computer?: string;
  /** That this computer takes the phone's push token. Absent from older desktops. */
  push?: true;
  /** The protocol this computer speaks, which says what else it takes. Absent before version 10. */
  protocol?: Count;
};

/** One effort as a picker names it. `delegates` is an effort a coordinator never takes. */
export type MobileEffortTerm = { id: AgentEffort; label: string; description?: string; delegates?: true };

/**
 * One engine as this build names it: the modes a picker offers, in order, whether it has a fast
 * mode, and the models it ships knowing, which stand for its catalogue wherever `engines` sends none.
 */
export type MobileEngineTerms = {
  id: AgentEngine;
  label: string;
  fastMode: boolean;
  policies: MobilePolicyTerm[];
  models: MobileModel[];
};

/** A mode a picker offers, as this build names it. */
export type MobilePolicyTerm = { id: ExecutionPolicy; label: string; description: string };

/** A role a thread may take, as this build names it. */
export type MobileRoleTerm = { id: ThreadRole; label: string };

/** Everything a phone app reads by name from the build it is connected to. */
export type MobileVocabulary = {
  engines: MobileEngineTerms[];
  /** Every effort, deepest first. */
  efforts: MobileEffortTerm[];
  /** Every role a thread may take, in menu order. Absent from older desktops. */
  roles?: MobileRoleTerm[];
};

type MobilePatchMessage = Sequenced & { kind: "patch"; patch: MobilePatch };

type MobileAckMessage = Sequenced & { kind: "ack"; requestId: string } & ({ ok: true } | { ok: false; message: string });

type MobileAnswerMessage = Sequenced & { kind: "answer"; requestId: string } & ({ ok: true; result: unknown } | { ok: false; message: string });

/**
 * A piece of an answer too large to hold the line for: the result's JSON, cut anywhere, in order.
 * The last piece completes it. Sent only to a phone that takes them.
 */
type MobilePartMessage = Sequenced & { kind: "part"; requestId: string; text: string; last: boolean };

type MobileErrorMessage = Sequenced & { kind: "error"; code: MobileErrorCode; message: string };

type MobilePingMessage = Sequenced & { kind: "ping"; at: number };

export type MobileServerMessage = MobilePairedMessage | MobileSnapshotMessage | MobilePatchMessage | MobileAckMessage | MobileAnswerMessage | MobilePartMessage | MobileErrorMessage | MobilePingMessage;

/** What a phone sends is the security boundary, so every field of it is read defensively. */
export function isMobileClientMessage(value: unknown): value is MobileClientMessage {
  if (!isRecord(value)) return false;
  if (value.kind === "pair") {
    return isCount(value.version)
      && (value.oldestComputer === undefined || isCount(value.oldestComputer))
      && isString(value.code, MAX_TOKEN_LENGTH)
      && isString(value.deviceName, MAX_DEVICE_NAME_LENGTH);
  }
  if (value.kind === "resume") {
    return isCount(value.version)
      && (value.oldestComputer === undefined || isCount(value.oldestComputer))
      && isString(value.token, MAX_TOKEN_LENGTH)
      && (value.sessionId === undefined || isString(value.sessionId))
      && isCount(value.lastSequence);
  }
  if (value.kind === "command") return isString(value.requestId) && isPhoneCommand(value.command);
  if (value.kind === "query") return isString(value.requestId) && isMobileQuery(value.query);
  if (value.kind === "pong" || value.kind === "ping") return isCount(value.at);
  if (value.kind === "push-token") return value.push === null || isPhonePush(value.push);
  if (value.kind === "saved") return isCount(value.sequence);
  if (value.kind === "part") return isString(value.id) && isCount(value.at) && typeof value.text === "string" && typeof value.last === "boolean";
  return false;
}


/**
 * A phone's message on its way to the window, which is the only process holding workspace state.
 * The server never answers one itself: it forwards, and the window says what happened.
 */
export type MobileRequest = {
  type: "mobile.request";
  requestId: string;
  sessionId: string;
  /** The phone the session belongs to, which keeps its own screen across sessions. */
  deviceId?: string;
  /** When the server stops waiting for the answer, in milliseconds since 1970. */
  answerBy?: number;
} & (
  | { op: "snapshot" }
  | { op: "command"; command: MobileCommand }
  | { op: "query"; query: MobileQuery }
);

export type MobileResponse = {
  type: "mobile.response";
  requestId: string;
} & ({ ok: true; result: unknown } | { ok: false; message: string });

export function isMobileRequest(value: unknown): value is MobileRequest {
  if (!isRecord(value)) return false;
  if (value.type !== "mobile.request" || !isString(value.requestId) || !isString(value.sessionId)) return false;
  if (value.deviceId !== undefined && !isString(value.deviceId)) return false;
  if (value.answerBy !== undefined && !(typeof value.answerBy === "number" && Number.isFinite(value.answerBy))) return false;
  if (value.op === "snapshot") return true;
  if (value.op === "command") return isPhoneCommand(value.command);
  if (value.op === "query") return isMobileQuery(value.query);
  return false;
}

/**
 * What the renderer calls and the main process implements, merged into `DesktopAPI`. Reading and
 * changing the bridge's settings are promises; the two subscriptions and the two pushes are not,
 * because a phone's traffic must never wait on the window's own turn.
 */
export type MobileDesktopAPI = {
  mobileState(): Promise<MobileServerState>;
  /** Turns the local server on or off. Off closes every live session. */
  setMobileEnabled(enabled: boolean): Promise<MobileServerState>;
  /** Mints the code the QR carries. Minting a second one discards the first. */
  createMobilePairingCode(): Promise<MobilePairingOffer>;
  /** Forgets a phone's token, which drops its session with it. */
  revokeMobileDevice(deviceId: string): Promise<MobileServerState>;
  /** Asks Tailscale again whether it is installed, signed in and issuing certificates, and serves the bridge once it is. */
  refreshTailscale(): Promise<MobileServerState>;
  onMobileState(listener: (state: MobileServerState) => void): () => void;
  onMobileRequest(listener: (request: MobileRequest) => void): () => void;
  answerMobileRequest(response: MobileResponse): void;
  /**
   * What one phone's session is shown moved, with the window's own state or that phone's screen. `view`
   * reads it as it stands when it is called, which is once that phone's line can carry it.
   */
  publishMobileView(view: () => MobileView, sessionId: string): void;
};
