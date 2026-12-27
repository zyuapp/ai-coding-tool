import type { HomeView } from "../../application/home-view";
import { CommandButton } from "./CommandControl";

/** What starting fresh left going, so forgetting the conversation never reads as dropping its work. */
function stillRunning(running: number) {
  if (!running) return "";
  return running === 1
    ? " Your thread is still running, and Home will tell you when it finishes."
    : ` Your ${running} threads are still running, and Home will tell you when they finish.`;
}

/** Home before anything has been said: what it is for, or, just after a fresh start, what became of the last conversation. */
export function HomeEmptyState({ home }: { home: HomeView }) {
  return (
    <div className="empty-state home-empty">
      <h2>What do you want done?</h2>
      {home.undoable
        ? <>
            <p role="status">Home has forgotten the last conversation.{stillRunning(home.running)}</p>
            <CommandButton variant="secondary" pill className="home-undo" command={{ type: "home.undo" }}>Undo</CommandButton>
          </>
        : <p>Ask for anything, in any project, on any of your computers. Home starts the threads for you.</p>}
    </div>
  );
}
