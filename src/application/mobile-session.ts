/** What a phone draws of the open thread beside its conversation, read off the same view the desktop's panels are. */
import type { deriveView } from "./workspace-view.js";
import type { MobileThreadView } from "../contracts/mobile.js";
import type { MobileAutomation, MobileGoal, MobileOffers } from "../contracts/mobile-panels.js";
import type { AutomationView } from "../domain/automation.js";
import { goalDetail, type ActiveGoal } from "../domain/goal.js";
import { linkOf } from "../domain/pull-request.js";
import type { Thread } from "../domain/thread.js";
import { retryLabel } from "../domain/run.js";

type View = ReturnType<typeof deriveView>;

type MobileSession = Required<Pick<MobileThreadView, "activity" | "context" | "offers" | "goal" | "pullRequest" | "automation">>;

const OFFERS = [false, true].map((compact) => [false, true].map((review): MobileOffers => ({ compact, review })));

export function projectSession(view: View, thread: Thread): MobileSession {
  const { pullRequest, goal, automation, retrying } = view;
  return {
    activity: view.compacting ? "Compacting messages…" : retrying ? retryLabel(retrying) : null,
    context: thread.contextUsage ? { tokens: thread.contextUsage.tokens, limit: thread.contextUsage.limit } : null,
    offers: OFFERS[Number(view.canCompact)]![Number(view.canReview)]!,
    goal: goal ? projectGoal(goal) : null,
    pullRequest: pullRequest.status === "found" ? linkOf(pullRequest.pullRequest) : thread.pullRequest ?? null,
    automation: automation ? projectAutomation(automation, view.lastFoundAt, view.lastChecked) : null,
  };
}

function projectGoal(goal: ActiveGoal): MobileGoal {
  return { objective: goal.objective, blocked: goal.status === "blocked", detail: goalDetail(goal) };
}

function projectAutomation(automation: AutomationView, lastFoundAt: number | null, lastChecked: { at: number; note: string } | null): MobileAutomation {
  const lastAt = automation.lastStatusAt ?? automation.lastRunAt;
  return {
    prompt: automation.prompt,
    schedule: automation.schedule,
    ...(automation.timezone ? { timezone: automation.timezone } : {}),
    ...(automation.policy ? { policy: automation.policy } : {}),
    ...(automation.surfaceWhen ? { surfaceWhen: automation.surfaceWhen } : {}),
    ...(automation.endsWhen ? { endsWhen: automation.endsWhen } : {}),
    paused: automation.paused,
    nextRunAt: automation.nextRunAt,
    runCount: automation.runCount,
    ...(lastAt === undefined ? {} : { last: { status: automation.lastStatus ?? null, at: lastAt } }),
    ...(lastFoundAt === null ? {} : { lastFoundAt }),
    ...(lastChecked ? { lastChecked: { at: lastChecked.at, note: lastChecked.note } } : {}),
    ...(automation.overrunCount ? { overruns: automation.overrunCount } : {}),
  };
}
