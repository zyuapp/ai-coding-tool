/** Which day of Home's conversation the window shows, and which computer's Home speaks for the threads here. */
import { now } from "./shared.js";
import { editThread, threadsOf } from "./thread-edits.js";
import type { SliceTransition } from "./slice.js";
import type { WorkspaceInput } from "./types.js";
import { shownThreadIn } from "../home-day.js";
import type { HomeViewState } from "../state/home.js";
import type { WorkspaceState } from "../workspace-state.js";
import { isHome, type HomeThread } from "../../domain/home.js";
import { homeDayAt } from "../../domain/home-days.js";

export const HOME_INPUTS = ["view.home-day", "home.speak"] as const;
type HomeInput = Extract<WorkspaceInput, { type: (typeof HOME_INPUTS)[number] }>;

export function reduceHome(state: WorkspaceState, input: HomeInput): SliceTransition<HomeViewState, HomeThread> {
  if (input.type === "home.speak") {
    const { homeId, usedAt } = input;
    const home = state.threads.find(isHome);
    if (!home || (home.home!.speaker?.usedAt ?? 0) >= usedAt) return {};
    return { edits: [editThread(threadsOf<HomeThread>(state), home.id, (item) => ({ home: { ...item.home, speaker: { homeId, usedAt } } }))] };
  }
  const { at } = input;
  if (at === null) return state.homeDay ? { patch: { homeDay: null } } : {};
  return isHome(shownThreadIn(state)) ? { patch: { homeDay: homeDayAt(at, now()) } } : {};
}
