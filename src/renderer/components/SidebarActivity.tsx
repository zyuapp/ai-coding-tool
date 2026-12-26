import { useCallback, useRef, useState, type RefObject } from "react";
import { LuCheckCheck as CheckCheck, LuChevronDown as ChevronDown, LuFolder as Folder, LuX as X } from "react-icons/lu";
import { rankedMatches } from "../../domain/match-rank";
import { projectName, type Project } from "../../domain/project";
import { toggled, type SidebarSection, type SidebarSections } from "../../domain/sidebar";
import type { ThreadHost } from "../../application/computers";
import { canDismiss, dismissableRows } from "../../application/coordination";
import type { ActivitySections } from "../../application/thread-order";
import type { Thread } from "../../domain/thread";
import { useDismissibleLayer } from "../focus";
import { Chip } from "../ui/Chip";
import { AnchoredMenuList, type MenuEntry } from "./PopoverMenu";
import type { ActivityRowRenderer } from "./SidebarThreadRow";
import "../ui/glass.css";

const PROJECT_MENU = "activity:project";

type ProjectFilterProps = {
  projects: Project[];
  projectHosts: Map<string, ThreadHost>;
  /** The projects the lists are narrowed to, or none for every project. */
  picked: string[];
  onSetPicked: (projectIds: string[]) => void;
  openMenu: string | null;
  onSetOpenMenu: (menu: string | null) => void;
};

/** The choices, narrowed by what is typed above them. A query matches a project's name or the computer that holds it. */
function ProjectMenu({ projects, projectHosts, picked, onSetPicked, onClose, anchor, menuRef }: Pick<ProjectFilterProps, "projects" | "projectHosts" | "picked" | "onSetPicked"> & {
  onClose: () => void;
  anchor: HTMLElement;
  menuRef: RefObject<HTMLDivElement | null>;
}) {
  const [query, setQuery] = useState("");
  const matches = rankedMatches(projects, query, (item) => [projectName(item), projectHosts.get(item.id)?.name]);
  const entries: MenuEntry[] = [
    ...(query.trim() ? [] : [{ label: "All projects", checked: !picked.length, onSelect: () => onSetPicked([]) }, "separator" as const]),
    ...matches.map((item) => ({
      label: projectName(item),
      detail: projectHosts.get(item.id)?.name,
      checked: picked.includes(item.id),
      staysOpen: true,
      onSelect: () => onSetPicked(toggled(picked, item.id)),
    })),
  ];
  return <AnchoredMenuList entries={entries} onClose={onClose} className="activity-filter-menu" anchor={anchor} menuRef={menuRef} align="start" checkable search={{ value: query, label: "Search projects", onChange: setQuery }} />;
}

/**
 * Which projects' threads the lists below rank: every one, or those ticked. A project on a paired computer
 * names the computer that holds it, the way its rows do.
 */
function ProjectFilter({ projects, projectHosts, picked, onSetPicked, openMenu, onSetOpenMenu }: ProjectFilterProps) {
  const open = openMenu === PROJECT_MENU;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  /** The trigger as state, so a menu already open on the first render still finds its anchor. */
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const anchorRef = useCallback((element: HTMLButtonElement | null) => {
    trigger.current = element;
    setAnchor(element);
  }, []);
  useDismissibleLayer(open, [root, menu], () => onSetOpenMenu(null), trigger);
  const selected = projects.filter((item) => picked.includes(item.id));
  const names = selected.map(projectName).join(", ");
  const only = selected.length === 1 ? selected[0] : undefined;
  const host = only && projectHosts.get(only.id);
  return (
    <div ref={root} className="activity-filter" data-popover-menu onBlur={(event) => {
      if (open && !event.currentTarget.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget)) onSetOpenMenu(null);
    }}>
      <button
        ref={anchorRef}
        type="button"
        className={`activity-filter-trigger raised${selected.length ? " narrowed" : ""}`}
        aria-label={`${selected.length > 1 ? "Projects" : "Project"}: ${names || "All projects"}`}
        data-tip={selected.length > 1 && !open ? names : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onSetOpenMenu(open ? null : PROJECT_MENU)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          onSetOpenMenu(PROJECT_MENU);
        }}
      >
        <Folder size={12} aria-hidden="true" />
        <span>{selected.length > 1 ? `${selected.length} projects` : names || "All projects"}</span>
        {host && <span className="activity-filter-host">{host.name}</span>}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {selected.length > 0 && (
        <button className="activity-filter-clear" type="button" aria-label="Show all projects" data-tip="All projects" onClick={() => {
          onSetPicked([]);
          trigger.current?.focus();
        }}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
      {open && anchor && <ProjectMenu projects={projects} projectHosts={projectHosts} picked={picked} onSetPicked={onSetPicked} onClose={() => onSetOpenMenu(null)} anchor={anchor} menuRef={menu} />}
    </div>
  );
}

/** The sidebar's lists, top to bottom, with the heading each is drawn under. */
const ACTIVITY_SECTIONS = [
  { key: "pinned", label: "Pinned" },
  { key: "priority", label: "Priority" },
  { key: "running", label: "Running" },
  { key: "threads", label: "Threads" },
  { key: "snoozed", label: "Snoozed" },
] as const satisfies ReadonlyArray<{ key: keyof ActivitySections & SidebarSection; label: string }>;

type SidebarActivityProps = {
  /** The threads ranked by what wants the user. */
  activityThreads: ActivitySections;
  sections: SidebarSections;
  blockedThreadIds: Set<string>;
  /** The threads under each coordinator, which a coordinator's row is dismissed with. */
  threadsByCoordinator: Map<string, Thread[]>;
  onSetSectionOpen: (section: SidebarSection, open: boolean) => void;
  onDismissAll: () => void;
  renderRow: ActivityRowRenderer;
  /** The projects the lists can be narrowed to, and those they are. */
  projectFilter: ProjectFilterProps;
};

function dismissAllLabel(count: number) {
  return count === 1 ? "Dismiss 1 thread" : `Dismiss all ${count} threads`;
}

export function SidebarActivity({ activityThreads, sections, blockedThreadIds, threadsByCoordinator, onSetSectionOpen, onDismissAll, renderRow, projectFilter }: SidebarActivityProps) {
  return (
    <>
      {/** One project has nothing to narrow to, unless the lists are narrowed to it already. */}
      {(projectFilter.projects.length > 1 || projectFilter.picked.length > 0) && <ProjectFilter {...projectFilter} />}
      {ACTIVITY_SECTIONS.map(({ key, label }) => {
        const threads = activityThreads[key];
        /** Pinned, Running and Snoozed only show while something is in them, so none is ever a heading over nothing. */
        if ((key === "pinned" || key === "running" || key === "snoozed") && threads.length === 0) return null;
        const dottedCount = key === "priority" ? dismissableRows(threads, threadsByCoordinator, blockedThreadIds).length : 0;
        return (
          <section className="activity-group" key={key}>
            <div className="section-heading activity-heading">
              <button className="section-toggle" type="button" onClick={() => onSetSectionOpen(key, !sections[key])} aria-expanded={sections[key]}>
                <span>{label}</span>
                {/** A folded list still says how much it holds, as part of its heading. */}
                {!sections[key] && threads.length > 0 && <Chip variant="count">{threads.length}</Chip>}
                <span className="section-chevron" aria-hidden="true" />
              </button>
              {key === "priority" && dottedCount > 0 && (
                <button className="section-action dismiss-all" type="button" onClick={onDismissAll} aria-label={dismissAllLabel(dottedCount)} data-tip={dismissAllLabel(dottedCount)}>
                  <CheckCheck size={16} aria-hidden="true" />
                </button>
              )}
            </div>
            {sections[key] && threads.length === 0 && key === "priority" && <p className="sidebar-empty">Nothing waiting</p>}
            {/** Only Priority speaks: a spinner appearing in Running is not news anyone needs read out. */}
            {sections[key] && <nav className={key === "priority" ? "task-list priority-list" : "task-list"} aria-label={label} aria-live={key === "priority" ? "polite" : undefined}>
              {threads.map((thread) => renderRow(thread, key === "priority" && canDismiss(thread, threadsByCoordinator.get(thread.id) ?? [], blockedThreadIds) ? "dismiss" : "none", key === "priority"))}
            </nav>}
          </section>
        );
      })}
    </>
  );
}
