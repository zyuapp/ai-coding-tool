/** What a phone reads about the open thread beside its conversation: its session, its checkout, and its schedule. */
import type { ExecutionPolicy } from "../domain/run.js";
import type { AutomationRunStatus } from "../domain/automation.js";
import type { PullRequestAnswer, PullRequestLink } from "../domain/pull-request.js";
import type { BranchesResult } from "./git.js";
import type { Count } from "./mobile.js";
import { isCount, isRecord, isString, MAX_PATH_LENGTH } from "./phone-commands.js";
import type { FileContent } from "./file-port.js";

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

/** What a phone reads beside its review: content, asked for when a screen showing it opens. */
export type MobilePanelQuery =
  /** The branches of the thread's checkout, or of the draft's project when `taskId` is absent. Answers {@link MobileBranches}. */
  | { kind: "branches"; taskId?: string }
  /** The pull request the thread's branch belongs to, asked of GitHub. Answers {@link MobilePullRequestAnswer}. */
  | { kind: "pull-request"; taskId: string }
  /** One of the images a message carried, by its place among them. Answers {@link MobileImage}. */
  | { kind: "attachment"; taskId: string; messageId: string; index: Count; preview?: boolean }
  /** A file in the thread's folders, or one a message of the thread names. Answers {@link MobileFileContent}. */
  | { kind: "file"; taskId: string; path: string }
  /** The whole input of a tool call, by its place in the thread and when it was made. Answers {@link MobileToolInput}. */
  | { kind: "tool-input"; taskId: string; index: Count; at: number };

const PANEL_QUERIES: { [Kind in MobilePanelQuery["kind"]]: (query: Record<string, unknown>) => boolean } = {
  branches: (query) => query.taskId === undefined || isString(query.taskId),
  "pull-request": (query) => isString(query.taskId),
  attachment: (query) => isString(query.taskId) && isString(query.messageId) && isCount(query.index) && (query.preview === undefined || typeof query.preview === "boolean"),
  file: (query) => isString(query.taskId) && isString(query.path, MAX_PATH_LENGTH),
  "tool-input": (query) => isString(query.taskId) && isCount(query.index) && typeof query.at === "number",
};

export function isMobilePanelQuery(value: unknown): value is MobilePanelQuery {
  return isRecord(value) && typeof value.kind === "string" && Object.hasOwn(PANEL_QUERIES, value.kind)
    && PANEL_QUERIES[value.kind as MobilePanelQuery["kind"]](value);
}
