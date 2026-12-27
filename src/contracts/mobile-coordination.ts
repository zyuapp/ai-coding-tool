/** What a phone shows of a coordinator, of the threads under it, and of a thread's place under one. */
import type { NextStep, OverviewGroup } from "../domain/coordination.js";
import type { PullRequestState } from "../domain/pull-request.js";
import type { AgentEngine } from "../domain/agent-engine.js";
import type { Count, MobileRunStatus } from "./mobile.js";

/**
 * A thread working under the open coordinator. `computer` names the paired computer that holds it, and
 * `online` says whether that computer's line is up, which is when the phone may open it. `online` is
 * absent from older desktops, which open no thread on another computer, as is everything from `group` on.
 */
export type MobileMember = {
  id: string;
  title: string;
  status: MobileRunStatus;
  computer?: string;
  online?: boolean;
  /** Which part of the Overview lists it. */
  group?: OverviewGroup;
  /** How it stands, and what it last said of itself. */
  line?: string;
  /** When its coordinator started it, which is where its card stands in Home's conversation. Absent once that conversation was put away. */
  startedAt?: number;
  /** Whether that is a fault or a stop the user has to see to. */
  stuck?: true;
  engine?: AgentEngine;
  /** The worktree it works in. Absent in the project's own checkout. */
  worktree?: string;
  /** Whether `task.resolve` files it away now. A resolved one is in that group, and `task.reopen` brings it back. */
  resolvable?: true;
  /** What `coordination.next-step` can tell it to do about its pull request, most pressing first. */
  steps?: MobileNextStep[];
  pullRequest?: MobileMemberPullRequest;
};

export type MobileNextStep = { id: NextStep; label: string };

/** A pull request that is a thread's own work. `line` says how it stands. */
export type MobileMemberPullRequest = { number: Count; url: string; title: string; state: PullRequestState; line: string };

/** What a coordinator keeps and what its threads have cost, beside the threads themselves. */
export type MobileCoordination = {
  /** Whether its threads' news sends no notice. */
  muted: boolean;
  /** What the threads it starts run on. Null until its engine names a model. */
  runsOn: MobileThreadModel | null;
  purpose: string | null;
  notes: MobileMemoryNote[];
  /** Whether its memory takes no more notes until one is forgotten. */
  full: boolean;
  /** Null until it or a thread under it has spent anything. */
  usage: MobileCoordinationUsage | null;
  worktrees: MobileMemberWorktree[];
};

/** `engine` is absent for a model this computer does not know. */
export type MobileThreadModel = { engine?: AgentEngine; model: string; effort?: string };

export type MobileMemoryNote = { id: string; text: string };

/** Tokens spent, most first. `own` is the coordinator's share of `total`. */
export type MobileCoordinationUsage = { total: Count; own: Count; models: MobileModelSpend[]; threads: MobileThreadSpend[] };
export type MobileModelSpend = { engine: AgentEngine; model: string; tokens: Count };
export type MobileThreadSpend = { id: string; title: string; tokens: Count };

/** A checkout its threads work in, which `worktree.delete` removes unless one of them is `busy` there. */
export type MobileMemberWorktree = { id: string; name: string; branch: string | null; threads: string[]; busy: boolean; deleting: boolean };

/** A thread's place under a coordinator, or the brief one left it with. */
export type MobilePlace = {
  /** Null once it works under none. */
  lead: MobileLead | null;
  /** What of its own waits on the user, which its coordinator's screen answers. */
  asking: string | null;
  brief: MobileBrief | null;
};

/** `id` is null for a coordinator on another computer that no computer here can open. */
export type MobileLead = { id: string | null; title: string; computer?: string };

/** What a coordinator handed a thread, as its brief reads it. `delivers` is already a label. */
export type MobileBrief = { intent: string; doneWhen: string; delivers: string };
