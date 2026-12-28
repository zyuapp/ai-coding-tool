import type { HomeView } from "../../application/home-view";
import { OVERVIEW_PANEL } from "../../application/workspace-dock";
import { CommandButton } from "./CommandControl";

/** What starting fresh left going, so forgetting the conversation never reads as dropping its work. */
function stillRunning(running: number) {
  if (!running) return "";
  return running === 1
    ? " Your thread is still running, and Home will tell you when it finishes."
    : ` Your ${running} threads are still running, and Home will tell you when they finish.`;
}

/** Home before anything has been said: what it is for, or, just after a fresh start, what became of the last conversation. */
export function HomeEmptyState({ home, remembers }: { home: HomeView; remembers: boolean }) {
  return (
    <div className="empty-state home-empty">
      <h2>What do you want done?</h2>
      {home.undoable
        ? <>
            <p role="status">Home has forgotten the last conversation{remembers ? ", but keeps its memory" : ""}.{stillRunning(home.running)}</p>
          </>
        : <p>Ask for anything, in any project, on any of your computers. Home starts the threads for you.</p>}
      {(home.undoable || remembers) && <div className="home-empty-actions">
        {home.undoable && <CommandButton variant="secondary" pill command={{ type: "home.undo" }}>Undo</CommandButton>}
        {remembers && <CommandButton variant="soft" pill command={{ type: "view.open-dock-panel", panel: OVERVIEW_PANEL }}>What Home remembers</CommandButton>}
      </div>}
    </div>
  );
}
