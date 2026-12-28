/** Which day of Home's conversation the window shows. */
import { now } from "./shared.js";
import type { SliceTransition } from "./slice.js";
import type { WorkspaceInput } from "./types.js";
import { shownThreadIn } from "../home-day.js";
import type { HomeViewState } from "../state/home.js";
import type { WorkspaceState } from "../workspace-state.js";
import { isHome } from "../../domain/home.js";
import { homeDayAt } from "../../domain/home-days.js";

export const HOME_INPUTS = ["view.home-day"] as const;
type HomeInput = Extract<WorkspaceInput, { type: (typeof HOME_INPUTS)[number] }>;

export function reduceHome(state: WorkspaceState, { at }: HomeInput): SliceTransition<HomeViewState> {
  if (at === null) return state.homeDay ? { patch: { homeDay: null } } : {};
  return isHome(shownThreadIn(state)) ? { patch: { homeDay: homeDayAt(at, now()) } } : {};
}
