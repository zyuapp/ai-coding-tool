import { useMemo, useRef, type ReactNode } from "react";
import { ApprovalCard } from "./ApprovalCard";
import { ConversationTimeline } from "./ConversationTimeline";
import { CoordinationBar, ThreadCards, ThreadCardsContext, type ThreadCardsView } from "./Coordination";
import { HomeEmptyState } from "./HomeEmptyState";
import { isHome } from "../../domain/home";
import { isCoordinator } from "../../domain/coordination";
import { useHomePage } from "../home-page";
import { InFlightList } from "./InFlightList";
import { useRowsInView } from "../rows-in-view";
import { usePullRequestReads } from "../task-workspace/pull-request-reads";
import type { useTaskWorkspace } from "../task-workspace/useTaskWorkspace";
import type { FindView } from "../../application/workspace-find";

type Workspace = ReturnType<typeof useTaskWorkspace>;

/**
 * Asks after the pull requests of a coordinator's threads for as long as it is on screen, whatever
 * panel is open, so its Overview stays current and a merge resolves the thread that made it.
 */
function CoordinatorReads({ asking, settled, read }: { asking: string; settled: boolean; read: () => void }) {
  usePullRequestReads(asking, settled, read);
  return null;
}

/** The transcript and everything drawn alongside it: the find bar and approvals. */
export function WorkspaceConversation({ workspace, find, findBar, onAnnotateSide }: {
  workspace: Workspace;
  find: FindView | null;
  findBar: ReactNode;
  onAnnotateSide: (quote: string) => void;
}) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const workAreaRef = useRef<HTMLDivElement>(null);
  const inView = useRowsInView(workAreaRef);
  /** A side chat is a thread too, so the main transcript only claims the bar when it is the one named. */
  const mine = find?.target.kind === "thread" && find.target.taskId === (workspace.currentThread?.id ?? null) ? find : null;
  const { coordination, worktreesById, actions } = workspace;
  const home = isHome(workspace.currentThread);
  const computerName = workspace.activeComputer?.name ?? (workspace.computerName || "This computer");
  /** A thread under a coordinator is answered from there, which its bar opens; one of Home's own asks on its own page. */
  const asking = isHome(coordination.lead ?? undefined) ? null : coordination.asking;
  /** Rebuilt only when one of its threads' views moves, which each card holds still against on its own. */
  const threadCards = useMemo((): ThreadCardsView | null => !coordination.coordinator ? null : {
    cards: new Map(coordination.members.map((view) => [view.thread.id, view])),
    worktrees: worktreesById,
    onSelect: actions.selectThread,
    ...(home ? { listedOn: computerName, inView } : {}),
  }, [coordination.coordinator, coordination.members, worktreesById, actions, home, computerName, inView]);
  /** Home shows one day of its conversation, and what it is doing now only where that belongs. */
  const page = useHomePage(workspace);
  const live = page?.live ?? true;
  /** What goes on now belongs to today, whose foot always keeps the room for it, so a thread starting or ending moves nothing. */
  const listing = page !== null && !page.earlier;
  return (
    <div ref={workAreaRef} className={`work-area ${asking ? "coordination-bar-on" : ""} ${listing ? "in-flight-on" : ""}`}>
      {isCoordinator(workspace.currentThread) && !home && <CoordinatorReads
        asking={workspace.memberPullRequests.asking}
        settled={workspace.memberPullRequests.settled}
        read={workspace.actions.readMemberPullRequests}
      />}
      {mine && findBar}
      {asking && <div className="coordination-head">
        <CoordinationBar lead={coordination.lead} remoteLead={coordination.remoteLead} asking={asking} onSelect={workspace.actions.selectThread} />
      </div>}
      <div className="conversation" ref={transcriptRef}>
        <ConversationTimeline
          key={page?.day}
          find={mine}
          currentThread={page?.thread ?? workspace.currentThread}
          engine={workspace.engine}
          engineLabel={workspace.engineLabel}
          folder={workspace.folder}
          {...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {})}
          status={live ? workspace.status : "idle"}
          compacting={workspace.compacting}
          retrying={workspace.retrying}
          limitPause={live ? workspace.limitPause : null}
          waitingOn={live ? workspace.waitingOn : null}
          blocked={workspace.approval !== undefined}
          streamingTail={live ? workspace.streamingTail : null}
          /** The place kept is today's; an earlier day opens at its end each time. */
          readingPoint={page?.earlier ? null : workspace.readingPoint}
          onReadingPointMove={page?.earlier ? undefined : (point) => {
            if (workspace.currentThread) void workspace.dispatch({ type: "view.reading-point", taskId: workspace.currentThread.id, point });
          }}
          scrollContainerRef={transcriptRef}
          restored={workspace.restored}
          {...(page ? { span: page, opening: <HomeEmptyState remembers={Boolean(coordination.memory?.notes.length)}>
            {page.starts.length > 0 && <ThreadCardsContext.Provider value={threadCards}><ThreadCards threadIds={page.starts.map((start) => start.id)} /></ThreadCardsContext.Provider>}
          </HomeEmptyState> } : {})}
          annotations={workspace.annotations}
          annotationReveal={workspace.annotationReveal}
          onAnnotateAdd={({ quote, note, anchor }) => void workspace.dispatch({ type: "annotation.add", quote, note, anchor })}
          onAnnotateNote={(annotationId, note) => void workspace.dispatch({ type: "annotation.note", annotationId, note })}
          onAnnotateRemove={(annotationId) => void workspace.dispatch({ type: "annotation.remove", annotationId })}
          onAnnotateSide={onAnnotateSide}
          threadCards={threadCards}
          starts={page?.starts ?? coordination.starts}
        />
        {/** A coordinator's own approval waits in its Needs-you card beside its threads'. */}
        {workspace.approval && !coordination.approvals.some(({ approval }) => approval.approvalId === workspace.approval?.approvalId) && (
          <ApprovalCard approval={workspace.approval} onDecide={workspace.actions.decideApproval} />
        )}
      </div>
      {listing && <InFlightList
        threads={workspace.inFlight}
        answered={coordination}
        inView={inView}
        openMenu={workspace.openMenu}
        onSetOpenMenu={workspace.actions.setOpenMenu}
        onSelect={workspace.actions.selectThread}
      />}
    </div>
  );
}
