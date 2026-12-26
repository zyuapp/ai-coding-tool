/** What a phone reads about the open thread beside its conversation: its session, its checkout, and its schedule. */
import type { ExecutionPolicy } from "../domain/run.js";
import type { AutomationRunStatus } from "../domain/automation.js";
import type { PullRequestAnswer, PullRequestLink } from "../domain/pull-request.js";
import type { BranchesResult } from "./git.js";
import type { ConversationMessage } from "../domain/conversation.js";
import type { Count } from "./mobile.js";
import { isCount, isRecord, isString, MAX_PATH_LENGTH } from "./phone-commands.js";
import { isCommitHashes } from "../domain/message-artifacts.js";
import type { FileContent } from "./file-port.js";
import { isTerminalFit, isTerminalSeen, type TerminalFit, type TerminalPage, type TerminalSeen } from "./terminal.js";
import type { SimulatorOrientation } from "../domain/simulator.js";
import { isBrowserFit, type BrowserFit } from "../domain/browser.js";

/** What the thread's dock holds beside its conversation. */
export type MobileDock = {
  terminals: MobileTerminal[];
  /** Null for a thread on a paired computer, whose pages, device and side chats stay with that computer. */
  pages: MobilePage[] | null;
  chats: MobileSideChat[] | null;
  /** The device its simulator panel shows. Null until one is opened, and where the computer runs none. */
  simulator: MobileSimulator | null;
};

/** A shell, which `terminal.input` types into and `terminal.close` ends. */
export type MobileTerminal = { id: string; title: string; running: boolean; exitCode?: number; error?: string };

/** A page in the browser panel, which `browser.gesture` touches. An empty `url` is a tab waiting for an address. */
export type MobilePage = { id: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string };

/** A conversation forked beside this one, which opens as a thread of its own and is gone once closed. */
export type MobileSideChat = { id: string; title: string; running: boolean };

/** The thread a side chat was forked beside. */
export type MobileBeside = { id: string; title: string };

export type MobileSimulator = { udid: string; name: string; ready: boolean; orientation: SimulatorOrientation; error?: string };

/** What a {@link MobilePanelQuery} of kind "terminal" answers, or null once the terminal is gone. */
export type MobileTerminalPage = TerminalPage;

/** The picture a page or a device shows. `data` is a base64 image, left out when it is the one `seen` names. */
export type MobileShot = { id: string; data?: string; width: Count; height: Count };

/** The simulators this computer has, or why it runs none. */
export type MobileSimulators = { devices: MobileDevice[]; refusal?: string };
export type MobileDevice = { udid: string; name: string; runtime: string; running: boolean };

/** How full the thread's context window is, as its engine last reported it. */
export type MobileContext = { tokens: Count; limit: Count };

/** What the thread's session takes now: `run.compact` when `compact`, `review.start` when `review`. */
export type MobileOffers = { compact: boolean; review: boolean };

/** The goal the thread works toward, which sending "/goal clear" ends. `detail` is how it stands, in the desktop's words. */
export type MobileGoal = { objective: string; blocked: boolean; detail: string };

/** The pull request the thread's work was last seen on. */
export type MobilePullRequest = PullRequestLink;

/** What a {@link MobilePanelQuery} of kind "pull-request" answers. */
export type MobilePullRequestAnswer = PullRequestAnswer;

/** What a {@link MobilePanelQuery} of kind "branches" answers. */
export type MobileBranches = BranchesResult;

/** The thread's recurring prompt, with when it runs next and how it has gone. */
export type MobileAutomation = {
  prompt: string;
  /** A five-field cron expression, or an ISO 8601 timestamp for a single run. */
  schedule: string;
  timezone?: string;
  policy?: ExecutionPolicy;
  /** What makes a run worth a notice. Absent on one that always notifies. */
  surfaceWhen?: string;
  /** What ends it. Absent on one that repeats until removed. */
  endsWhen?: string;
  paused: boolean;
  nextRunAt: number | null;
  runCount: Count;
  /** How its last tick went, and when. */
  last?: { status: AutomationRunStatus | null; at: number };
  lastFoundAt?: number;
  /** What its last silent run looked at. */
  lastChecked?: { at: number; note: string };
  /** How many ticks were dropped because the run before was still going. */
  overruns?: Count;
};

/** What a {@link MobilePanelQuery} of kind "attachment" answers. `data` is base64. */
export type MobileImage = { data: string; contentType: string };

/** What a {@link MobilePanelQuery} of kind "file" answers. */
export type MobileFileContent = FileContent;

/** What a {@link MobilePanelQuery} of kind "tool-input" answers. */
export type MobileToolInput = { text: string };

/** The messages a search matched, newest first, and how many matches they hold. `capped` when there are more. */
export type MobileFind = { found: MobileFound[]; matches: Count; capped: boolean };

/** A message that matched: its place in the whole thread, and its words around the first match. */
export type MobileFound = { index: Count; at: number; kind: ConversationMessage["kind"]; excerpt: string; matches: Count };

/** What a phone reads beside its review: content, asked for when a screen showing it opens. */
export type MobilePanelQuery =
  /** The branches of the thread's checkout, or of the draft's project when `taskId` is absent. Answers {@link MobileBranches}. */
  | { kind: "branches"; taskId?: string }
  /** Which of these hashes are commits the thread's checkout holds. Answers those that are. */
  | { kind: "commits"; taskId: string; hashes: string[] }
  /** The pull request the thread's branch belongs to, asked of GitHub. Answers {@link MobilePullRequestAnswer}. */
  | { kind: "pull-request"; taskId: string }
  /** One of the images a message carried, by its place among them. Answers {@link MobileImage}. */
  | { kind: "attachment"; taskId: string; messageId: string; index: Count; preview?: boolean }
  /** A file in the thread's folders, or one a message of the thread names. Answers {@link MobileFileContent}. */
  | { kind: "file"; taskId: string; path: string }
  /** The whole input of a tool call, by its place in the thread and when it was made. Answers {@link MobileToolInput}. */
  | { kind: "tool-input"; taskId: string; index: Count; at: number }
  /**
   * One of the thread's subagents, with the last `limit` steps of its log. Answers a `MobileSubagentRead`,
   * or null while it still says what the `seen` answer did.
   */
  | { kind: "subagent"; taskId: string; id: string; limit?: Count; seen?: string }
  /** One of the thread's workflows, and more of its agent at `agent`. Answers a `MobileWorkflowRead`. */
  | { kind: "workflow"; taskId: string; id: string; agent?: Count }
  /** Where the thread's words and tool inputs say `text`. Answers {@link MobileFind}. */
  | { kind: "find"; taskId: string; text: string }
  /** The checkouts the app keeps, as `worktree.refresh` last read them. Answers a `MobileWorktrees`. */
  | { kind: "worktrees" }
  /**
   * A terminal's lines since those `seen`, answered once there are some or a moment has passed. Answers
   * {@link MobileTerminalPage} or null. `fit` gives the shell the phone's own size while the phone reads it.
   */
  | { kind: "terminal"; terminalId: string; seen?: TerminalSeen; fit?: TerminalFit }
  /**
   * What a browser tab shows. Answers {@link MobileShot}, or null for a tab with no page loaded.
   * `fit` has the page laid out at the phone's own size, unless a run is under way in its thread or the
   * window is showing it.
   */
  | { kind: "page"; tabId: string; seen?: string; fit?: BrowserFit }
  /** What a simulator shows. Answers {@link MobileShot}. */
  | { kind: "simulator"; udid: string; seen?: string }
  /** Answers {@link MobileSimulators}. */
  | { kind: "simulators" };

/** The most of a subagent's log one read carries. */
const MAX_STEPS = 2_000;

const PANEL_QUERIES: { [Kind in MobilePanelQuery["kind"]]: (query: Record<string, unknown>) => boolean } = {
  branches: (query) => query.taskId === undefined || isString(query.taskId),
  commits: (query) => isString(query.taskId) && isCommitHashes(query.hashes),
  "pull-request": (query) => isString(query.taskId),
  attachment: (query) => isString(query.taskId) && isString(query.messageId) && isCount(query.index) && (query.preview === undefined || typeof query.preview === "boolean"),
  file: (query) => isString(query.taskId) && isString(query.path, MAX_PATH_LENGTH),
  "tool-input": (query) => isString(query.taskId) && isCount(query.index) && typeof query.at === "number",
  subagent: (query) => isString(query.taskId) && isString(query.id) && (query.limit === undefined || isCount(query.limit) && query.limit > 0 && query.limit <= MAX_STEPS) && (query.seen === undefined || isString(query.seen)),
  workflow: (query) => isString(query.taskId) && isString(query.id) && (query.agent === undefined || isCount(query.agent)),
  find: (query) => isString(query.taskId) && isString(query.text),
  worktrees: () => true,
  terminal: (query) => isString(query.terminalId) && (query.seen === undefined || isTerminalSeen(query.seen)) && (query.fit === undefined || isTerminalFit(query.fit)),
  page: (query) => isString(query.tabId) && (query.seen === undefined || isString(query.seen)) && (query.fit === undefined || isBrowserFit(query.fit)),
  simulator: (query) => isString(query.udid) && (query.seen === undefined || isString(query.seen)),
  simulators: () => true,
};

export function isMobilePanelQuery(value: unknown): value is MobilePanelQuery {
  return isRecord(value) && typeof value.kind === "string" && Object.hasOwn(PANEL_QUERIES, value.kind)
    && PANEL_QUERIES[value.kind as MobilePanelQuery["kind"]](value);
}
