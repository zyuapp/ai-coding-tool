import type { HomeDay } from "../../domain/home-days.js";

/** The earlier day Home is open on, or null for today. Session-only, so Home always opens on today. */
export type HomeViewState = { homeDay: HomeDay | null };

export function initialHomeViewState(): HomeViewState {
  return { homeDay: null };
}
