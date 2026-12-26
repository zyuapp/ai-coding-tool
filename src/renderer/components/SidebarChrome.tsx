import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LuMonitor as Monitor, LuMonitorOff as MonitorOff, LuSquarePen as SquarePen } from "react-icons/lu";
import { awayStatus, type ComputerFilter, type ComputerLink } from "../../domain/computers";
import { toggled } from "../../domain/sidebar";
import { useDismissibleLayer } from "../focus";
import { IconButton } from "../ui/Button";
import { MenuList, type MenuItem } from "./PopoverMenu";
import { shortcutTip } from "./TooltipLayer";

const NEW_THREAD_TIP = shortcutTip("New thread", "Mod+N");

type ComputerSwitchProps = {
  links: ComputerLink[];
  /** What this computer calls itself. */
  name: string;
  filter: ComputerFilter;
  onSetFilter: (filter: ComputerFilter) => void;
  openMenu: string | null;
  onSetOpenMenu: (menu: string | null) => void;
};

const COMPUTER_MENU = "sidebar:computers";

/**
 * Which computers' threads the lists below draw: every one, or those ticked. A header button the
 * size of its neighbours, pressed while the lists are narrowed.
 */
function ComputerSwitch({ links, name, filter, onSetFilter, openMenu, onSetOpenMenu }: ComputerSwitchProps) {
  const open = openMenu === COMPUTER_MENU;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismissibleLayer(open, [root], () => onSetOpenMenu(null), trigger);
  /** A computer that is not connected says whether it is being dialled again or waiting to be. */
  const choices: Array<{ id: string; label: string; away?: string }> = [
    { id: "this", label: name || "This computer" },
    ...links.map((link) => ({ id: link.id, label: link.name, ...(link.status !== "connected" ? { away: awayStatus(link.status) } : {}) })),
  ];
  const picked = choices.filter((choice) => filter.includes(choice.id));
  const narrowed = picked.length > 0;
  const listed = narrowed ? picked : choices;
  const away = listed.filter((choice) => choice.away);
  /** With every computer picked out of reach the whole button says so; with only some, a dot on it does. */
  const offline = narrowed && away.length === picked.length;
  const someAway = away.length > 0 && !offline;
  const Screen = offline ? MonitorOff : Monitor;
  const tip = narrowed
    ? `Only ${picked.map((choice) => `${choice.id === "this" ? name || "this computer" : choice.label}${choice.away ? ` (${choice.away})` : ""}`).join(", ")}`
    : ["Computers", ...away.map((choice) => `${choice.label} ${choice.away}`)].join(" · ");
  const entries: MenuItem[] = [
    { label: "All", checked: !narrowed, onSelect: () => onSetFilter([]) },
    ...choices.map((choice) => ({
      label: choice.label,
      checked: filter.includes(choice.id),
      staysOpen: true,
      className: choice.away ? "offline" : undefined,
      detail: choice.away && `${choice.away[0]!.toUpperCase()}${choice.away.slice(1)}`,
      onSelect: () => onSetFilter(toggled(filter, choice.id)),
    })),
  ];
  return (
    <div ref={root} className="computer-switch" data-popover-menu onBlur={(event) => {
      if (open && !event.currentTarget.contains(event.relatedTarget)) onSetOpenMenu(null);
    }}>
      <IconButton
        ref={trigger}
        className={`computer-switch-trigger${narrowed ? " active" : ""}${offline ? " offline" : ""}${someAway ? " some-away" : ""}`}
        label={someAway ? `Computers, ${away.length} offline` : "Computers"}
        tip={tip}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onSetOpenMenu(open ? null : COMPUTER_MENU)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          onSetOpenMenu(COMPUTER_MENU);
        }}
      >
        <Screen size={16} aria-hidden="true" />
        {narrowed && <span className="computer-switch-name">{picked.length === 1 ? picked[0]!.label : `${picked.length} computers`}</span>}
      </IconButton>
      {open && <MenuList entries={entries} onClose={() => onSetOpenMenu(null)} className="computer-switch-menu" />}
    </div>
  );
}

type SidebarHeaderProps = {
  /** The paired computers, whose switch the header shows only once there is one. */
  computerLinks: ComputerLink[];
  computerName: string;
  computerFilter: ComputerFilter;
  openMenu: string | null;
  onSetComputerFilter: (filter: ComputerFilter) => void;
  onSetOpenMenu: (menu: string | null) => void;
  onNewThread: () => void;
};

/** The strip the traffic lights stand in, with what starts a thread and which computers the lists draw from. */
export function SidebarHeader({ computerLinks, computerName, computerFilter, openMenu, onSetComputerFilter, onSetOpenMenu, onNewThread }: SidebarHeaderProps) {
  return (
    <div className="traffic-space">
      {computerLinks.length > 0 && <ComputerSwitch links={computerLinks} name={computerName} filter={computerFilter} onSetFilter={onSetComputerFilter} openMenu={openMenu} onSetOpenMenu={onSetOpenMenu} />}
      <IconButton size="md" label="New thread" tip={NEW_THREAD_TIP} onClick={onNewThread}>
        <SquarePen size={16} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

const MIN_SIDEBAR_WIDTH = 270;
/** How far one arrow press moves the edge, and one with Shift held. */
const KEY_STEP = 10;
const SHIFT_KEY_STEP = 50;

/** Sets the sidebar's width from where its right edge should be, and returns the width it took. */
function resizeSidebar(target: HTMLElement, clientX: number) {
  const sidebar = target.parentElement;
  if (!sidebar) return null;
  const width = Math.round(Math.min(innerWidth / 2, Math.max(MIN_SIDEBAR_WIDTH, clientX - sidebar.getBoundingClientRect().left)));
  /** The width is a custom property because the hidden state slides the sidebar out by that same width. */
  sidebar.style.setProperty("--sidebar-width", `${width}px`);
  return width;
}

function sidebarWidth(target: HTMLElement) {
  const width = target.parentElement?.getBoundingClientRect().width;
  return width ? Math.round(width) : null;
}

function resetSidebar(target: HTMLElement) {
  target.parentElement?.style.removeProperty("--sidebar-width");
  return sidebarWidth(target);
}

/**
 * The edge the sidebar is dragged wider by, which the arrow keys nudge ten pixels at a time, fifty
 * with Shift, Home and End take to its narrowest and widest, and a double-click or Enter puts back.
 */
export function SidebarResizer() {
  const edge = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [widest, setWidest] = useState(() => Math.round(innerWidth / 2));
  useLayoutEffect(() => {
    if (edge.current) setWidth(sidebarWidth(edge.current));
  }, []);
  /** The window narrowing caps the sidebar at half of it, so what the edge reports follows. */
  useEffect(() => {
    const measure = () => {
      setWidest(Math.round(innerWidth / 2));
      if (edge.current) setWidth(sidebarWidth(edge.current));
    };
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const resizeTo = (target: HTMLElement, clientX: number) => {
    const next = resizeSidebar(target, clientX);
    if (next !== null) setWidth(next);
  };
  return (
    <div
      ref={edge}
      className="sidebar-resizer"
      role="separator"
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={widest}
      aria-valuenow={width ?? undefined}
      tabIndex={0}
      data-tip="Drag to resize · Double-click to reset"
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
      onMouseDown={(event) => event.preventDefault()}
      onDoubleClick={(event) => setWidth(resetSidebar(event.currentTarget))}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeTo(event.currentTarget, event.clientX);
      }}
      onKeyDown={(event) => {
        const target = event.currentTarget;
        const sidebar = target.parentElement;
        if (!sidebar) return;
        const { left, right } = sidebar.getBoundingClientRect();
        const step = event.shiftKey ? SHIFT_KEY_STEP : KEY_STEP;
        if (event.key === "Enter") setWidth(resetSidebar(target));
        else if (event.key === "Home") resizeTo(target, left);
        else if (event.key === "End") resizeTo(target, left + innerWidth);
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight") resizeTo(target, right + (event.key === "ArrowLeft" ? -step : step));
        else return;
        event.preventDefault();
      }}
    />
  );
}
