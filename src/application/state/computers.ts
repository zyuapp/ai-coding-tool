import type { ComputerFilter, ComputerLink, ComputerPairing, DiscoveredComputer } from "../../domain/computers.js";
import type { WorkspaceState } from "../workspace-state.js";
import type { OutgoingMessage } from "../outgoing-messages.js";
import { frontDock } from "../workspace-dock.js";

/** A paired computer as this one holds it: the link, and the last state it published. */
export type PairedComputer = ComputerLink & {
  state: WorkspaceState | null;
  /** Set while its line is back but its state is not, when a new thread was being written for it on screen. */
  redraft?: true;
};

export type ComputersState = {
  /** What this computer calls itself, which is how a paired computer tags this one's rows. */
  name: string;
  /** Computers on the tailnet that answered, as of the last look. */
  found: DiscoveredComputer[];
  searching: boolean;
  searchError: string | null;
  paired: PairedComputer[];
  pairing: ComputerPairing | null;
  /** The paired computer whose thread the conversation is showing. Null for this computer's own. */
  active: string | null;
  /** The paired computer that was on screen when its line dropped, put back once it is up again unless the window has moved on. */
  dropped: string | null;
  /** The computers the sidebar is narrowed to. Older builds read a text `filter` from this state, so that name stays unused. */
  picked: ComputerFilter;
  /**
   * Coordinators gone from here, cleared from the archive or outliving their time in it, whose threads
   * on paired computers are let go once each computer says it still holds one. Kept between launches,
   * newest last.
   */
  discardedLeads: string[];
  /** Messages on their way to threads on paired computers, oldest first. Session-only. */
  outgoing: OutgoingMessage[];
};

/** How many coordinators gone from here are remembered for threads elsewhere that may still work under them. */
export const MAX_DISCARDED_LEADS = 50;

export const NO_COMPUTERS: ComputersState = { name: "", found: [], searching: false, searchError: null, paired: [], pairing: null, active: null, dropped: null, picked: [], discardedLeads: [], outgoing: [] };

export type ComputersSliceState = {
  /** The computers this one is paired with, each mirrored here as it changes there. Session-only. */
  computers: ComputersState;
};

export function initialComputersState(): ComputersSliceState {
  return { computers: NO_COMPUTERS };
}

/**
 * `picked` as far as it still names computers, in the order the menu lists them. Naming every
 * computer is naming none, so one paired later is listed too.
 */
export function settledFilter(picked: ComputerFilter, paired: readonly Pick<ComputerLink, "id">[]): ComputerFilter {
  const known = ["this", ...paired.map((computer) => computer.id)].filter((id) => picked.includes(id));
  if (known.length > paired.length) return [];
  return known.length === picked.length && known.every((id, index) => id === picked[index]) ? picked : known;
}

/** The paired computer whose thread is on screen, while its line is up. One whose line is down shows nothing and takes nothing. */
export function activeComputer(state: ComputersSliceState): PairedComputer | null {
  const { active, paired } = state.computers;
  const computer = active === null ? null : paired.find((computer) => computer.id === active) ?? null;
  return computer?.status === "connected" ? computer : null;
}

/** `id` while it names a paired computer, else null. */
export function pairedId(computers: Pick<ComputersState, "paired">, id: string | null): string | null {
  return id !== null && computers.paired.some((computer) => computer.id === id) ? id : null;
}

/**
 * Whether a paired computer on screen stays there: while its line is up, and while it is down, when
 * its terminal is in front, which waits to restore the same shell, or a new thread is being written
 * for it, which must never turn into one for this computer.
 */
export function keepsScreen(computer: PairedComputer): boolean {
  if (computer.status === "connected") return true;
  if (!computer.state) return false;
  if (computer.state.currentId === null) return true;
  const { dock } = frontDock(computer.state);
  return dock.open && dock.terminals.some((terminal) => terminal.id === dock.tab);
}

/** The computer whose thread or draft the window shows, which may be offline while {@link keepsScreen} holds. */
export function selectedComputer(state: ComputersSliceState): PairedComputer | null {
  const computer = state.computers.paired.find((computer) => computer.id === state.computers.active);
  return computer && keepsScreen(computer) ? computer : null;
}
