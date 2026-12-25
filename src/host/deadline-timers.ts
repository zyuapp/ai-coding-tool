import type { WorkspaceInput } from "../application/workspace-reducer.js";
import type { EffectHost } from "./effect-host.js";
import { createSnoozeTimer } from "./snooze-timer.js";

type DeadlineSchedules = Pick<EffectHost, "scheduleSnoozeExpiry" | "scheduleLimitReset" | "scheduleIdleCompaction" | "scheduleCoordinationWake">;

/** The deadlines the reducer keeps, each with one timer that tells it when the next has come. */
export function createDeadlineTimers(dispatch: (input: WorkspaceInput) => Promise<void> | void): { schedules: DeadlineSchedules; dispose: () => void } {
  const snoozes = createSnoozeTimer((at) => { void dispatch({ type: "snoozes.elapsed", at }); });
  const limits = createSnoozeTimer((at) => { void dispatch({ type: "limits.elapsed", at }); });
  const idleCompaction = createSnoozeTimer((at) => { void dispatch({ type: "idle-compaction.due", at }); });
  const coordination = createSnoozeTimer((at) => { void dispatch({ type: "coordination.due", at }); });
  return {
    schedules: {
      scheduleSnoozeExpiry: snoozes.schedule,
      scheduleLimitReset: limits.schedule,
      scheduleIdleCompaction: idleCompaction.schedule,
      scheduleCoordinationWake: coordination.schedule,
    },
    dispose: () => { for (const timer of [snoozes, limits, idleCompaction, coordination]) timer.dispose(); },
  };
}
