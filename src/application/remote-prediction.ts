import type { AppCommand } from "../contracts/commands.js";
import { reduce, type WorkspaceInput } from "./workspace-reducer.js";
import type { WorkspaceState } from "./workspace-state.js";

/**
 * Commands whose result the reducer alone decides and that land the same way run twice, so what they
 * do to a paired computer's state can be drawn here before that computer has answered.
 */
const PREDICTED: ReadonlySet<WorkspaceInput["type"]> = new Set<AppCommand["type"]>([
  "task.select", "task.new", "view.set-focused", "view.dock-keys", "view.jump-choose",
  "view.set-dock-open", "view.set-dock-expanded", "view.open-dock-panel", "view.close-dock-panel", "view.close-thread-tab",
  "view.select-dock-tab", "view.select-dock-index", "view.inspect-subagent", "view.open-workflow", "terminal.select",
  "task.rename", "task.set-pinned", "task.dismiss", "task.archive", "task.restore", "task.snooze", "task.unsnooze",
  "task.set-policy", "task.set-model", "task.set-effort", "task.set-fast-mode",
]);

/**
 * A paired computer's state with what was asked of it here already done, until it answers. Only the
 * state is taken from the reducer: the effects are that computer's to carry out. Its own answer
 * always wins, since each request is replayed over its newest state and dropped once answered.
 */
export function createRemotePrediction(show: (state: WorkspaceState) => void) {
  const pending = new Set<readonly WorkspaceInput[]>();
  let held: WorkspaceState | null = null;

  function foretell() {
    let shown = held;
    if (!shown) return;
    for (const inputs of pending) {
      try {
        shown = inputs.reduce((state, input) => reduce(state, input).state, shown);
      } catch { /* A build too different to foretell is waited for. */ }
    }
    show(shown);
  }

  return {
    /** That computer's newest state. */
    take(state: WorkspaceState) {
      held = state;
      foretell();
    },
    /** Shows a request as done until it is answered. One that cannot be foretold is only waited for. */
    until<T>(answered: Promise<T>, inputs: readonly WorkspaceInput[]): Promise<T> {
      if (!inputs.every((input) => PREDICTED.has(input.type))) return answered;
      pending.add(inputs);
      foretell();
      return answered.finally(() => { pending.delete(inputs); foretell(); });
    },
  };
}
