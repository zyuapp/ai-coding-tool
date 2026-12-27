import { memo } from "react";
import { LuTarget as Target } from "react-icons/lu";
import type { HomeView } from "../../application/home-view";
import { HOME_TITLE } from "../../domain/home";
import { WorkingMark } from "./WorkingMark";

/** Home's row, which stands above the lists whatever they are narrowed to. */
export const HomeRow = memo(function HomeRow({ home, active, onSelect }: { home: HomeView; active: boolean; onSelect: (threadId: string) => void }) {
  return (
    <button type="button" className={`task-row home-row${active ? " active" : ""}`} aria-current={active ? "page" : undefined} onClick={() => onSelect(home.id)}>
      <Target className="home-mark" size={18} aria-hidden="true" />
      <span className="task-row-text">
        <span>{HOME_TITLE}</span>
        <small data-tip={home.line} data-tip-overflow>{home.line}</small>
      </span>
      {home.asking
        ? <span className="task-attention approval" aria-hidden="true" />
        : home.working || home.running > 0
          ? <WorkingMark aria-hidden="true" />
          : home.unread && <span className="task-attention" role="img" aria-label="New reply" />}
    </button>
  );
});
