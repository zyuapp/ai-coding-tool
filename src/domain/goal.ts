export type ActiveGoal = {
  objective: string;
  /** A native provider may stop for a reason the user can resolve without discarding the goal. */
  status: "active" | "blocked";
  iterations?: number;
  lastReason?: string;
};

/** How a goal stands, in the words its row shows. */
export function goalDetail(goal: ActiveGoal): string {
  if (goal.status === "blocked") return goal.lastReason ?? "Needs attention";
  return goal.iterations && goal.iterations > 1 ? `Pass ${goal.iterations}` : "Working toward goal";
}

