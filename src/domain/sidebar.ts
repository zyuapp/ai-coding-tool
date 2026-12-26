/** Every foldable list in the sidebar, top to bottom: the threads the user pinned, then the rest by what wants the user. */
export const SIDEBAR_SECTIONS = ["pinned", "priority", "running", "threads", "snoozed"] as const;

export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];

export type SidebarSections = Record<SidebarSection, boolean>;

/** Every list unfolded, which is how the app starts before the user folds anything. */
export const OPEN_SIDEBAR_SECTIONS: SidebarSections = { pinned: true, priority: true, running: true, threads: true, snoozed: true };

export function isSidebarSection(value: unknown): value is SidebarSection {
  return SIDEBAR_SECTIONS.includes(value as SidebarSection);
}

/** What a list is narrowed to once `id` is ticked, or unticked if it was. */
export function toggled(picked: readonly string[], id: string): string[] {
  return picked.includes(id) ? picked.filter((item) => item !== id) : [...picked, id];
}
