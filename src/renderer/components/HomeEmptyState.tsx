import type { ReactNode } from "react";
import { OVERVIEW_PANEL } from "../../application/workspace-dock";
import { CommandButton } from "./CommandControl";

/** Home on a day nothing has been said: what it is for, over whatever `children` from before still goes on. */
export function HomeEmptyState({ remembers, children }: { remembers: boolean; children?: ReactNode }) {
  return (
    <div className="empty-state home-empty">
      <h2>What do you want done?</h2>
      <p>Ask for anything, in any project, on any of your computers. Home starts the threads for you.</p>
      {remembers && <CommandButton className="home-empty-memory" variant="soft" pill command={{ type: "view.open-dock-panel", panel: OVERVIEW_PANEL }}>What Home remembers</CommandButton>}
      {children}
    </div>
  );
}
