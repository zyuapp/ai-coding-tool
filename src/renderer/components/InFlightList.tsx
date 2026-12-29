import { memo, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { LuChevronDown as ChevronDown, LuChevronUp as ChevronUp, LuHourglass as Hourglass } from "react-icons/lu";
import type { CoordinationView } from "../../application/coordination-view";
import { STATUS_LABELS } from "../../application/coordinated-thread-status";
import type { InFlightThread } from "../../application/in-flight";
import { useDismissibleLayer } from "../focus";
import type { RowsInView } from "../rows-in-view";
import { ListRow } from "../ui/List";
import { CoordinationStatusMark } from "./Coordination";
import { HostMark } from "./HostMark";
import "../ui/glass.css";
import "./coordination.css";
import "./in-flight.css";

const IN_FLIGHT_MENU = "home:in-flight";

/** The narrowest a row reads at, and how many stand side by side at most. */
const ROW_WIDTH = 220;
const MOST_ROWS = 3;

/** How many rows fit side by side. */
function useRowsAcross(column: RefObject<HTMLElement | null>): number {
  const [across, setAcross] = useState(MOST_ROWS);
  useLayoutEffect(() => {
    const element = column.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    /** With no width it is out of sight, and keeps what it had. */
    const measure = () => { if (element.clientWidth) setAcross(Math.min(MOST_ROWS, Math.max(1, Math.floor(element.clientWidth / ROW_WIDTH)))); };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [column]);
  return across;
}

/**
 * What is going on now, on one line over the composer whatever its count: the first few threads, those
 * waiting on the user leading, and a key that opens the rest upward over the conversation. A thread
 * the page already shows, by its own row or by what it asks over the composer, is left out until it is
 * scrolled away.
 */
export function InFlightList({ threads, answered, inView, openMenu, onSetOpenMenu, onSelect }: {
  threads: readonly InFlightThread[];
  /** What the Needs-you card holds, which names the thread that asks. */
  answered: Pick<CoordinationView, "approvals" | "decisions">;
  inView: RowsInView;
  openMenu: string | null;
  onSetOpenMenu: (menu: string | null) => void;
  onSelect: (threadId: string) => void;
}) {
  const seen = useSyncExternalStore(inView.subscribe, inView.read);
  const column = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const across = useRowsAcross(column);
  const asked = new Set([...answered.approvals, ...answered.decisions].map(({ thread }) => thread.id));
  const listed = threads.filter(({ id }) => !seen.has(id) && !asked.has(id));
  const rest = listed.length - across;
  const open = openMenu === IN_FLIGHT_MENU && rest > 0;
  useDismissibleLayer(open, [list], () => onSetOpenMenu(null), more);
  const select = (threadId: string) => {
    if (open) onSetOpenMenu(null);
    onSelect(threadId);
  };
  return (
    <div className="in-flight">
      <div ref={column} className="in-flight-column">
        {listed.length > 0 && <div ref={list} className={`glass-float in-flight-list${open ? " open" : ""}${rest > 0 ? " full" : ""}`}>
          <div className="in-flight-rows" role="list" aria-label="Going on now">
            {(open ? listed : listed.slice(0, across)).map((thread) => <InFlightRow key={thread.id} thread={thread} onSelect={select} />)}
          </div>
          {rest > 0 && <button
            ref={more}
            type="button"
            className="in-flight-more"
            aria-expanded={open}
            aria-label={open ? "Show fewer" : `Show all ${listed.length} threads`}
            data-tip={open ? "Show fewer" : "Show all"}
            onClick={() => onSetOpenMenu(open ? null : IN_FLIGHT_MENU)}
          >
            {!open && <span>+{rest}</span>}
            {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
          </button>}
        </div>}
      </div>
    </div>
  );
}

const InFlightRow = memo(function InFlightRow({ thread: { id, title, status, project, computer }, onSelect }: { thread: InFlightThread; onSelect: (threadId: string) => void }) {
  const label = status === "paused" ? "Paused" : STATUS_LABELS[status];
  return (
    <div className={`coordination-item in-flight-row ${status}`} role="listitem" data-thread-id={id}>
      <ListRow
        aria-label={`Open ${title}, ${[label, project, computer].filter(Boolean).join(", ")}`}
        leading={status === "paused" ? <Hourglass className="task-paused" size={14} aria-hidden="true" /> : <CoordinationStatusMark status={status} />}
        title={title}
        detail={<><span className="in-flight-status">{label}</span>{computer && <> · <HostMark name={computer} /></>}{project && ` · ${project}`}</>}
        onClick={() => onSelect(id)}
      />
    </div>
  );
});
