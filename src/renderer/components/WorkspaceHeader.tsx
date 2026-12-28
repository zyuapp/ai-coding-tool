import { LuChevronLeft as ChevronLeft, LuChevronRight as ChevronRight, LuClipboardList as ClipboardList, LuEraser as Eraser, LuFocus as Focus, LuFolderOpen as FolderOpen, LuPanelLeft as PanelLeft, LuPanelRight as PanelRight, LuPencil as Pencil } from "react-icons/lu";
import type { InstalledApp } from "../../contracts/ipc";
import type { Thread } from "../../domain/thread";
import { isHome } from "../../domain/home";
import { CommandButton, CommandIconButton } from "./CommandControl";
import type { DockLauncher } from "./dock-registry";
import { HostMark } from "./HostMark";
import { OpenInMenu } from "./OpenInMenu";
import { PopoverMenu } from "./PopoverMenu";
import { RenameInput, useRenaming } from "./SidebarRename";
import { threadMenuEntries } from "./thread-menu";
import { shortcutTip } from "./TooltipLayer";
import type { ThreadRole } from "../../domain/thread-role";
import { Button, IconButton } from "../ui/Button";

const BACK_TIP = shortcutTip("Back", "Mod+[");
const FORWARD_TIP = shortcutTip("Forward", "Mod+]");

type WorkspaceHeaderProps = {
  currentThread?: Thread;
  folder: string;
  /** What the folder is called, which is the project's name rather than the directory's. */
  folderLabel: string;
  /** The paired computer the thread lives on, for one that is not this computer's own. */
  host?: { id: string; name: string; offline: boolean; reconnecting?: boolean } | null;
  sidebarOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  sessionPanelOpen: boolean;
  rightDockOpen: boolean;
  /** The right panel's views with a key of their own here, while the panel is not there to list them. */
  dockKeys: readonly DockLauncher[];
  /** Zen mode, offered only on a thread with messages; `tip` names its keystroke. */
  zen: { available: boolean; tip: string; onEnter: () => void };
  workingSubagents: number;
  openMenu: string | null;
  /** False while the thread has no checkout to hand over, such as a worktree still being made. */
  canOpenFolder: boolean;
  onSetOpenMenu: (menu: string | null) => void;
  /** The applications this machine has, for the menu that hands the checkout to one. */
  apps: InstalledApp[] | null;
  onListApps: () => void;
  onOpenInApp: (appId: string) => void;
  onRenameThread: (threadId: string, title: string) => void;
  onForkThread: (threadId: string, worktree: boolean) => void;
  onArchiveThread: (threadId: string) => void;
  onSetPinned: (threadId: string, pinned: boolean) => void;
  onSetThreadRole: (threadId: string, role: ThreadRole | null) => void;
  /** The coordinators on the computer holding the thread, which are the only ones that can take it. */
  coordinators: readonly Thread[];
  onSetCoordinator: (threadId: string, coordinatorId: string | null) => void;
  /** Whether desktop notices are on at all, which a coordinator's mute only narrows. */
  notifications: boolean;
  onSetMuted: (threadId: string, muted: boolean) => void;
  /** Whether Stop all has anything under the thread to stop. */
  stoppable: boolean;
  onStopAll: (threadId: string) => void;
  onToggleSidebar: () => void;
  onToggleSessionPanel: () => void;
  onToggleRightDock: () => void;
  onChooseFolder: () => void;
};

type HeadingProps = Pick<WorkspaceHeaderProps, "currentThread" | "folder" | "folderLabel" | "host" | "openMenu" | "onSetOpenMenu" | "onRenameThread" | "onForkThread" | "onArchiveThread" | "onSetPinned" | "onSetThreadRole" | "coordinators" | "onSetCoordinator" | "notifications" | "onSetMuted" | "stoppable" | "onStopAll">;

function ThreadHeading(props: HeadingProps) {
  /** Home keeps its name and its place, so its heading offers neither renaming nor the thread's menu. */
  if (isHome(props.currentThread)) return <h1><span className="heading-thread">{props.currentThread!.title}</span></h1>;
  return <NamedHeading {...props} />;
}

function NamedHeading({ currentThread, folder, folderLabel, host, openMenu, onSetOpenMenu, onRenameThread, onForkThread, onArchiveThread, onSetPinned, onSetThreadRole, coordinators, onSetCoordinator, notifications, onSetMuted, stoppable, onStopAll }: HeadingProps) {
  const name = useRenaming((threadId, value) => { if (value.trim()) onRenameThread(threadId, value); });
  return (
    <>
    <div className="thread-heading-line">
      <h1>
        {currentThread && name.editing === currentThread.id
          ? <RenameInput
              inputRef={name.input}
              className="task-rename heading-rename"
              label={`Rename ${currentThread.title}`}
              value={currentThread.title}
              required
              onCommit={(value) => name.commit(currentThread.id, value)}
              onCancel={name.cancel}
            />
          : currentThread
            ? <button type="button" ref={(element) => { name.row.current = element; }} className="heading-thread renamable" data-tip={currentThread.title} data-tip-overflow onClick={(event) => name.start(currentThread.id, event.currentTarget)}>
                <span>{currentThread.title}</span>
                <Pencil size={14} aria-hidden="true" data-tip="Rename" />
              </button>
            : <span className="heading-thread">{folder ? "New thread" : "New chat"}</span>}
      </h1>
      {currentThread && <PopoverMenu
        id={`thread-heading:${currentThread.id}`}
        openMenu={openMenu}
        onSetOpenMenu={onSetOpenMenu}
        label="Thread actions"
        className="thread-heading-menu"
        anchored
        items={threadMenuEntries(currentThread, {
          onRename: () => name.start(currentThread.id),
          onFork: (worktree) => onForkThread(currentThread.id, worktree),
          onArchive: () => onArchiveThread(currentThread.id),
          onSetPinned: (pinned) => onSetPinned(currentThread.id, pinned),
          onSetRole: (role) => onSetThreadRole(currentThread.id, role),
          coordinators,
          onSetCoordinator: (coordinatorId) => onSetCoordinator(currentThread.id, coordinatorId),
          notifications,
          onSetMuted: (muted) => onSetMuted(currentThread.id, muted),
          stoppable,
          onStopAll: () => onStopAll(currentThread.id),
        })}
      />}
    </div>
    {(host || folder) && <p className="heading-place">
      {host && <>
        <HostMark name={host.name} offline={host.offline} reconnecting={host.reconnecting} className="heading-host" />
        {host.offline && (host.reconnecting
          ? <span className="heading-host-state" role="status">Reconnecting…</span>
          : <CommandButton variant="link" className="heading-host-state" command={{ type: "computers.reconnect", id: host.id }} data-tip={`Reconnect to ${host.name}`}>Reconnect</CommandButton>)}
        {folder && <span className="heading-separator" aria-hidden="true">/</span>}
      </>}
      {folder && <span className="heading-project" data-tip={host ? `${folder} on ${host.name}` : folder}>{folderLabel}</span>}
    </p>}
    </>
  );
}

export function WorkspaceHeader({ currentThread, folder, folderLabel, host, sidebarOpen, canGoBack, canGoForward, onGoBack, onGoForward, sessionPanelOpen, rightDockOpen, dockKeys, zen, workingSubagents, openMenu, canOpenFolder, apps, onListApps, onSetOpenMenu, onOpenInApp, onRenameThread, onForkThread, onArchiveThread, onSetPinned, onSetThreadRole, coordinators, onSetCoordinator, notifications, onSetMuted, stoppable, onStopAll, onToggleSidebar, onToggleSessionPanel, onToggleRightDock, onChooseFolder }: WorkspaceHeaderProps) {
  const working = workingSubagents > 0 ? `${workingSubagents} ${workingSubagents === 1 ? "agent" : "agents"} working` : "";
  /** What it starts over is this computer's Home, so another's offers nothing here. */
  const startsFresh = isHome(currentThread) && !host && currentThread!.messages.length > 0;
  const openIn = { blocked: canOpenFolder ? null : "Worktree is still being created", apps, onListApps, onOpenInApp };
  return (
    <header className={`topbar ${sidebarOpen ? "" : "traffic-inset"}`.trimEnd()}>
      <div className="toolbar-group glass-pane">
        <IconButton label={`${sidebarOpen ? "Hide" : "Show"} sidebar`} tip={shortcutTip("Sidebar", "Mod+B")} pressed={sidebarOpen} onClick={onToggleSidebar}>
          <PanelLeft size={18} aria-hidden="true" />
        </IconButton>
        <IconButton className="thread-nav-key" label="Go back" tip={BACK_TIP} disabled={!canGoBack} onClick={onGoBack}>
          <ChevronLeft size={18} aria-hidden="true" />
        </IconButton>
        <IconButton className="thread-nav-key" label="Go forward" tip={FORWARD_TIP} disabled={!canGoForward} onClick={onGoForward}>
          <ChevronRight size={18} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="task-heading">
        <div>
          <ThreadHeading
            key={currentThread?.id ?? "draft"}
            currentThread={currentThread}
            folder={folder}
            folderLabel={folderLabel}
            host={host}
            openMenu={openMenu}
            onSetOpenMenu={onSetOpenMenu}
            onRenameThread={onRenameThread}
            onForkThread={onForkThread}
            onArchiveThread={onArchiveThread}
            onSetPinned={onSetPinned}
            onSetThreadRole={onSetThreadRole}
            coordinators={coordinators}
            onSetCoordinator={onSetCoordinator}
            notifications={notifications}
            onSetMuted={onSetMuted}
            stoppable={stoppable}
            onStopAll={onStopAll}
          />
          {!folder && !isHome(currentThread) && <Button variant="soft" className="heading-choose-folder" data-tip="Choose a project folder" aria-label="Choose a project folder" icon={<FolderOpen size={14} aria-hidden="true" />} onClick={onChooseFolder}><span>Choose a project folder</span></Button>}
        </div>
      </div>
      {startsFresh && currentThread!.home?.setAside && <CommandButton variant="soft" pill command={{ type: "home.undo" }}>Undo</CommandButton>}
      <div className="toolbar-group glass-pane">
        {startsFresh && (
          <CommandIconButton label="Start fresh" command={{ type: "home.start-fresh" }}>
            <Eraser size={18} aria-hidden="true" />
          </CommandIconButton>
        )}
        {folder && <OpenInMenu {...openIn} openMenu={openMenu} onSetOpenMenu={onSetOpenMenu} />}
        {folder && zen.available && (
          <IconButton className="zen-toggle" label="Enter zen mode" tip={zen.tip} onClick={zen.onEnter}>
            <Focus size={18} aria-hidden="true" />
          </IconButton>
        )}
        <IconButton
          className="session-summary-toggle"
          label={`${sessionPanelOpen ? "Hide" : "Show"} session summary${working ? `, ${working}` : ""}`}
          tip={working ? `Session summary · ${working}` : "Session summary"}
          pressed={sessionPanelOpen}
          onClick={onToggleSessionPanel}
        >
          <ClipboardList size={18} aria-hidden="true" />
          {workingSubagents > 0 && <span className="toggle-count">{workingSubagents}</span>}
        </IconButton>
      </div>
      <div className="toolbar-group glass-pane">
        {!rightDockOpen && dockKeys.map((key) => (
          <IconButton key={key.id} className="dock-key" label={key.title} tip={key.disabledReason ? `${key.title} · ${key.disabledReason}` : key.title} aria-disabled={key.disabled || undefined} onClick={key.disabled ? undefined : key.open}>
            <key.icon size={18} aria-hidden="true" />
          </IconButton>
        ))}
        <IconButton label={`${rightDockOpen ? "Hide" : "Show"} right panel`} tip={shortcutTip("Right panel", "Mod+\\")} pressed={rightDockOpen} onClick={onToggleRightDock}>
          <PanelRight size={18} aria-hidden="true" />
        </IconButton>
      </div>
    </header>
  );
}
