import { LuCircleAlert as CircleAlert, LuClock as Clock, LuFolderGit2 as FolderGit2, LuFolderSymlink as FolderSymlink, LuGitBranch as GitBranch, LuMessageCircle as MessageCircle, LuPlus as Plus, LuWaypoints as Waypoints, LuX as X } from "react-icons/lu";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { DraftBranch } from "../../application/workspace-state";
import type { StartPlace, ThreadHost } from "../../application/computers";
import type { MobileWorktreeChoice } from "../../contracts/mobile";
import { HostMark } from "./HostMark";
import { BranchMenu } from "./BranchMenu";
import { useBranches } from "../use-branches";
import { pathSegments } from "../../domain/paths";
import { projectName, type Project } from "../../domain/project";
import { useDismissibleLayer } from "../focus";
import { MenuEdgeAction, MenuGroup, MenuItem, MenuNote, MenuScroll, MenuSearch, MenuSeparator, MenuSurface, MenuTrigger, useListKeys, useRoomAbove } from "../ui/Menu";
import { Button, IconButton, ToggleButton } from "../ui/Button";
import { Chip } from "../ui/Chip";
import "../ui/glass.css";

const THIS_COMPUTER_NAME = "This computer";

/** This computer, where the picker names it beside paired ones. */
const THIS_COMPUTER = "this";

const placeId = (place: StartPlace | undefined) => place?.host?.id ?? THIS_COMPUTER;
const placeName = (place: StartPlace | undefined) => place?.host?.name ?? THIS_COMPUTER_NAME;

/** Which projects a typed query keeps, matched on the name and path, and on the computer where one is named. */
export function matchProjects(projects: Project[], query: string, computer = "") {
  const needle = query.trim().toLowerCase();
  if (!needle) return projects;
  return projects.filter((project) => `${projectName(project)} ${project.root} ${computer}`.toLowerCase().includes(needle));
}

/** The recently picked projects that still exist, newest first. */
function recentProjects(projects: Project[], recentIds: readonly string[]) {
  const byId = new Map(projects.map((project) => [project.id, project]));
  return recentIds.flatMap((id) => byId.get(id) ?? []);
}

/** Projects named like another on the same computer, which their parent folder tells apart. */
function namesakes(projects: Project[]) {
  const counts = new Map<string, number>();
  for (const project of projects) counts.set(projectName(project), (counts.get(projectName(project)) ?? 0) + 1);
  return new Set(projects.filter((project) => (counts.get(projectName(project)) ?? 0) > 1).map((project) => project.id));
}

function parentFolder(root: string) {
  return pathSegments(root).at(-2) ?? "/";
}

function byName(projects: Project[]) {
  return [...projects].sort((a, b) => projectName(a).localeCompare(projectName(b)) || a.root.localeCompare(b.root));
}

type ThreadStartOptionsProps = {
  /** Every computer a thread can start on, this one first, each listed whether or not it has a project. */
  places: readonly StartPlace[];
  projectId: string | null;
  /** The paired computer the draft starts on. Null for this one. */
  computerId?: string | null;
  projectsOpen: boolean;
  /** Each new value opens the project list afresh, with an empty search holding the keys. */
  projectsToken?: number;
  onSetProjectsOpen: (open: boolean) => void;
  /** Project ids last picked here, newest first. Ids with no project are skipped. */
  recentProjectIds?: readonly string[];
  /** The project's registered workspace, which is what the branches are read from. */
  workspaceId?: string;
  branch: DraftBranch | null;
  worktree: boolean;
  /** Names the checkout the thread starts in when the user picked one the project already has. */
  startsInWorktree?: string;
  /** No project starts the thread as a chat, in a scratch workspace of its own. Every pick is reported, the current one included. */
  onSelectProject: (projectId?: string, computerId?: string) => void;
  /** `computerId`, here and above, is the computer picked under, `this` for this one. Absent while none is paired. */
  onAddProject: (computerId?: string) => void;
  /** `create` names a branch the repository does not have yet, made when the thread starts. */
  onSelectBranch: (branch: string | null, create?: boolean) => void;
  onSetWorktree: (worktree: boolean) => void;
  /** The project's existing checkouts, any of which the thread can start in instead of a new one. */
  worktreeChoices?: readonly MobileWorktreeChoice[];
  onStartInWorktree?: (worktreeId: string) => void;
  /** Whether the thread starts as a coordinator, which a chat can be too. */
  coordinator: boolean;
  onSetCoordinator: (coordinator: boolean) => void;
};

const NO_CHOICES: readonly MobileWorktreeChoice[] = [];

/**
 * Where in the project the thread works: the project itself, a new checkout, or one the project
 * already has. With no checkout yet it is a plain toggle for a new one.
 */
function WorktreeField({ worktree, choices, onSetWorktree, onStartIn }: { worktree: boolean; choices: readonly MobileWorktreeChoice[]; onSetWorktree: (worktree: boolean) => void; onStartIn?: (worktreeId: string) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listKeys = useListKeys();
  useDismissibleLayer(open, [root], () => setOpen(false), trigger);
  if (!choices.length || !onStartIn) {
    return <ToggleButton className="thread-start-toggle" tone="accent" pressed={worktree} icon={<FolderSymlink size={14} />} onClick={() => onSetWorktree(!worktree)}>Worktree</ToggleButton>;
  }
  const pick = (act: () => void) => () => { setOpen(false); act(); };
  return (
    <div className="thread-start-field" ref={root}>
      <MenuTrigger ref={trigger} variant="field" chosen={worktree} icon={<FolderSymlink size={14} />} aria-label={`Worktree: ${worktree ? "New worktree" : "None"}`} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{worktree ? "New worktree" : "Worktree"}</span>
      </MenuTrigger>
      {open && <MenuSurface checkable scroll className="picker-popover thread-start-popover" onKeyDown={listKeys}>
        <div role="listbox" aria-label="Worktree">
          <MenuItem role="option" checked={!worktree} onClick={pick(() => { if (worktree) onSetWorktree(false); })}>No worktree</MenuItem>
          <MenuItem role="option" checked={worktree} onClick={pick(() => { if (!worktree) onSetWorktree(true); })}>New worktree</MenuItem>
          <MenuGroup label="Existing worktrees">
            {choices.map((choice) => (
              <MenuItem key={choice.id} role="option" checked={false} detail={choice.branch ?? "Detached"} onClick={pick(() => onStartIn(choice.id))}>{choice.name}</MenuItem>
            ))}
          </MenuGroup>
        </div>
      </MenuSurface>}
    </div>
  );
}

function CoordinatorToggle({ coordinator, onSetCoordinator }: Pick<ThreadStartOptionsProps, "coordinator" | "onSetCoordinator">) {
  return (
    <ToggleButton className="thread-start-toggle thread-start-coordinator" tone="accent" pressed={coordinator} icon={<Waypoints size={14} />} onClick={() => onSetCoordinator(!coordinator)}>Coordinator</ToggleButton>
  );
}

type ProjectPickerProps = Pick<ThreadStartOptionsProps, "places" | "projectId" | "onAddProject"> & {
  computerId: string | null;
  recentProjectIds: readonly string[];
  onPick: (projectId?: string, computerId?: string) => void;
};

/** One computer's rows, whichever list they are drawn in. `named` says the computer in each row's label. */
function placeRows({ projectId, computerId, onPick }: Pick<ProjectPickerProps, "projectId" | "computerId" | "onPick">, named: boolean) {
  const label = (name: string, place: StartPlace) => `${name} on ${placeName(place)}`;
  const at = (place: StartPlace) => named ? placeId(place) : undefined;
  const drafted = (place: StartPlace) => !named || computerId === (place.host?.id ?? null);
  return {
    noProject: (place: StartPlace) => <MenuItem role="option" aria-label={named ? label("No project", place) : undefined} checked={!projectId && drafted(place)} onClick={() => onPick(undefined, at(place))}>No project</MenuItem>,
    projects: (place: StartPlace, listed: Project[]) => {
      const shared = namesakes(place.projects);
      return listed.map((item) => {
        const parent = shared.has(item.id) ? parentFolder(item.root) : undefined;
        const name = `${projectName(item)}${parent ? ` in ${parent}` : ""}`;
        return (
          <MenuItem key={item.id} role="option" aria-label={named ? label(name, place) : parent ? name : undefined} checked={item.id === projectId && drafted(place)} onClick={() => onPick(item.id, at(place))}>
            <span className="thread-start-project-name" data-tip={projectName(item)} data-tip-overflow>{projectName(item)}</span>
            {parent && <small data-tip={parent} data-tip-overflow>{parent}</small>}
          </MenuItem>
        );
      });
    },
  };
}

type PlaceRows = ReturnType<typeof placeRows>;

function AwayNote({ host }: { host: ThreadHost }) {
  return <MenuNote>{host.reconnecting ? "Reconnecting…" : "Offline"}</MenuNote>;
}

/** One computer's whole list: no project, what was picked lately, then every project, with adding one pinned below. */
function PlaceProjects({ place, rows, recentProjectIds, label, onAddProject }: { place: StartPlace; rows: PlaceRows; recentProjectIds: readonly string[]; label: string; onAddProject: () => void }) {
  if (place.host?.offline) return <AwayNote host={place.host} />;
  const recent = recentProjects(place.projects, recentProjectIds);
  const all = rows.projects(place, byName(place.projects));
  return <>
    <MenuScroll role="listbox" aria-label={label}>
      {/** Leaving the project behind is how a chat is started, so it leads the list, set apart from the projects. */}
      {rows.noProject(place)}
      {all.length > 0 && <MenuSeparator />}
      {recent.length > 0 && <MenuGroup label={<span className="thread-start-group-label"><Clock size={12} />Recent</span>}>{rows.projects(place, recent)}</MenuGroup>}
      {/** Below Recent, an unlabelled list would read as more of it, so it is named. */}
      {recent.length > 0 ? <MenuGroup label="All projects">{all}</MenuGroup> : all}
    </MenuScroll>
    <MenuEdgeAction className="thread-start-add-project" mark={<Plus size={14} />} onClick={onAddProject}>Add project…</MenuEdgeAction>
  </>;
}

/** What a search finds: on one computer a plain list, on several each computer that matches, by its name or by what it holds. */
function FoundProjects({ places, rows, query, onAddProject }: Pick<ProjectPickerProps, "places" | "onAddProject"> & { rows: PlaceRows; query: string }) {
  const several = places.length > 1;
  const found = places.flatMap((place) => {
    const projects = place.host?.offline ? [] : byName(matchProjects(place.projects, query, several ? placeName(place) : ""));
    return projects.length || (several && placeName(place).toLowerCase().includes(query.trim().toLowerCase())) ? [{ place, projects }] : [];
  });
  return (
    <MenuScroll role="listbox" aria-label="Projects">
      {!found.length && <MenuNote className="thread-start-empty">No project matches</MenuNote>}
      {found.map(({ place, projects }) => !several ? rows.projects(place, projects) : (
        <MenuGroup key={placeId(place)} label={<HostMark name={placeName(place)} offline={place.host?.offline} reconnecting={place.host?.reconnecting} />}>
          {place.host?.offline ? <AwayNote host={place.host} /> : <>
            {rows.noProject(place)}
            {rows.projects(place, projects)}
            <MenuItem role="option" aria-label={`Add project on ${placeName(place)}`} checked={false} mark={<Plus size={14} />} onClick={() => onAddProject(placeId(place))}>Add project…</MenuItem>
          </>}
        </MenuGroup>
      ))}
    </MenuScroll>
  );
}

/**
 * The computers beside the projects of the one the caret is on. The arrows walk the computers, right
 * or Enter goes into the projects, left comes back out.
 */
function ComputerColumns({ places, computerId, focusFirst, rows, recentProjectIds, onAddProject }: Pick<ProjectPickerProps, "places" | "computerId" | "recentProjectIds" | "onAddProject"> & { focusFirst: RefObject<boolean>; rows: PlaceRows }) {
  const [shownId, setShownId] = useState(computerId ?? THIS_COMPUTER);
  const shown = places.find((place) => placeId(place) === shownId) ?? places[0]!;
  const computers = useRef<HTMLDivElement>(null);
  const projects = useRef<HTMLDivElement>(null);
  const listKeys = useListKeys();
  const focusComputer = () => computers.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  /** Lands on the draft's own project, else on the first project rather than on having none. */
  const enter = () => {
    const options = [...projects.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []];
    (options.find((option) => option.getAttribute("aria-selected") === "true") ?? options[1] ?? options[0])?.focus();
  };
  /** The picker opens on the computers. Coming back from a search leaves the caret in the search. */
  useLayoutEffect(() => {
    if (!focusFirst.current) return;
    focusFirst.current = false;
    focusComputer();
  }, [focusFirst]);
  /** Arrows stay within their own column, and only a computer's top row leads up to the search. */
  const columnKeys = (move: "ArrowRight" | "ArrowLeft", go: () => void) => (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === move && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      go();
    } else if (event.key.length > 1 && !(event.key === "ArrowUp" && event.currentTarget.querySelector(".menu-item") === event.target)) listKeys(event);
  };
  return (
    <div className="thread-start-columns">
      <div ref={computers} className="menu-scroll thread-start-computers" role="listbox" aria-label="Computers" onKeyDown={columnKeys("ArrowRight", enter)}>
        {places.map((place) => (
          <MenuItem
            key={placeId(place)}
            role="option"
            aria-selected={place === shown}
            chevron
            onFocus={() => setShownId(placeId(place))}
            onClick={() => { flushSync(() => setShownId(placeId(place))); enter(); }}
          >
            <HostMark name={placeName(place)} offline={place.host?.offline} reconnecting={place.host?.reconnecting} />
          </MenuItem>
        ))}
      </div>
      <div ref={projects} className="thread-start-projects" onKeyDown={columnKeys("ArrowLeft", focusComputer)}>
        <PlaceProjects key={placeId(shown)} place={shown} rows={rows} recentProjectIds={recentProjectIds} label={`Projects on ${placeName(shown)}`} onAddProject={() => onAddProject(placeId(shown))} />
      </div>
    </div>
  );
}

/** Where the thread starts, whose search begins empty each time it opens. With several computers the computer comes first. */
function ProjectPicker({ places, projectId, computerId, recentProjectIds, onPick, onAddProject }: ProjectPickerProps) {
  const [query, setQuery] = useState("");
  const several = places.length > 1;
  const rows = placeRows({ projectId, computerId, onPick }, several);
  const focusFirst = useRef(true);
  const listKeys = useListKeys();
  const surface = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useRoomAbove(surface);
  const searching = query.trim() !== "";
  const columns = several && !searching;
  return (
    <MenuSurface
      ref={surface}
      checkable
      scroll
      className={`picker-popover thread-start-popover${several ? " thread-start-places" : ""}`}
      data-keeps-keys
      onKeyDown={(event) => {
        if (!columns || event.target === search.current) {
          if (columns && event.key === "ArrowDown") {
            event.preventDefault();
            surface.current?.querySelector<HTMLButtonElement>('.thread-start-computers [aria-selected="true"]')?.focus();
          } else listKeys(event);
          return;
        }
        /** A letter typed on a row starts the search, which takes the keystroke itself as the caret lands there. */
        if (event.key === "ArrowUp" || (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey)) {
          if (event.key === "ArrowUp") event.preventDefault();
          search.current?.focus();
        }
      }}
    >
      <MenuSearch label="Search projects" value={query} onChange={setQuery} inputRef={search} autoFocus={!several} />
      {searching ? <FoundProjects places={places} rows={rows} query={query} onAddProject={onAddProject} />
        : columns ? <ComputerColumns places={places} computerId={computerId} focusFirst={focusFirst} rows={rows} recentProjectIds={recentProjectIds} onAddProject={onAddProject} />
          : <PlaceProjects place={places[0]!} rows={rows} recentProjectIds={recentProjectIds} label="Projects" onAddProject={() => onAddProject()} />}
    </MenuSurface>
  );
}

/**
 * What the user is about to start still needs to know: on which computer, in which project, if any, which branch it starts
 * from, and whether it gets a checkout of its own. No project makes it a chat. Nothing here touches
 * disk — the first message does that.
 */
export function ThreadStartOptions({ places, projectId, computerId = null, projectsOpen, projectsToken, onSetProjectsOpen, recentProjectIds = [], workspaceId, branch, worktree, startsInWorktree, onSelectProject, onAddProject, onSelectBranch, onSetWorktree, worktreeChoices = NO_CHOICES, onStartInWorktree, coordinator, onSetCoordinator }: ThreadStartOptionsProps) {
  const [branchesOpen, setBranchesOpen] = useState(false);
  const projectRef = useRef<HTMLDivElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const branchRef = useRef<HTMLDivElement>(null);
  const branchTrigger = useRef<HTMLButtonElement>(null);
  const branchMenu = useRef<HTMLDivElement>(null);
  useDismissibleLayer(projectsOpen, [projectRef], () => onSetProjectsOpen(false), projectTrigger);
  useDismissibleLayer(branchesOpen, [branchRef, branchMenu], () => setBranchesOpen(false), branchTrigger);
  const place = places.find((item) => (item.host?.id ?? null) === computerId);
  const project = place?.projects.find((item) => item.id === projectId);
  const branches = useBranches(workspaceId);

  const current = branches?.status === "available" ? branches.current : null;
  const unreadable = branches?.status === "error" && !branch;
  /** Until the user picks one, the thread starts from wherever the checkout already is. */
  const selected = branch?.name ?? current;
  const branchLabel = selected ?? (unreadable ? "Branches unavailable" : "Current branch");

  /** With nowhere to work a thread can only be a chat, so all it has left to answer is whether it coordinates. */
  if (places.length < 2 && !places[0]?.projects.length) {
    return (
      <div className="thread-start glass-pane" aria-label="How this thread starts">
        <div className="thread-start-git">
          <Button variant="ghost" icon={<Plus size={14} />} onClick={() => onAddProject()}>Add project</Button>
          <CoordinatorToggle coordinator={coordinator} onSetCoordinator={onSetCoordinator} />
        </div>
      </div>
    );
  }
  const host = place?.host;
  const showComputers = places.length > 1;
  const label = project ? projectName(project) : "No project";

  return (
    <div className="thread-start glass-pane" aria-label="How this thread starts">
      <div className="thread-start-field thread-start-project" ref={projectRef}>
        <MenuTrigger ref={projectTrigger} variant="field" icon={project ? <FolderGit2 size={14} /> : <MessageCircle size={14} />} aria-label={`Project: ${label}${showComputers ? ` on ${placeName(place)}` : ""}`} aria-haspopup="listbox" aria-expanded={projectsOpen} onClick={() => onSetProjectsOpen(!projectsOpen)}>
          <span className="thread-start-project-label">
            <span>{label}</span>
            {showComputers && <HostMark name={placeName(place)} offline={host?.offline} reconnecting={host?.reconnecting} />}
          </span>
        </MenuTrigger>
        {projectsOpen && <ProjectPicker
          key={projectsToken}
          places={places}
          projectId={project?.id ?? null}
          computerId={computerId}
          recentProjectIds={recentProjectIds}
          onPick={(id, computer) => { onSetProjectsOpen(false); onSelectProject(id, computer); }}
          onAddProject={(computer) => { onSetProjectsOpen(false); onAddProject(computer); }}
        />}
      </div>

      <div className="thread-start-git">
        {/** A checkout that already exists is entered as it stands, so there is no branch left to pick
          *  and no second checkout to ask for. Clearing it puts the thread back in the project. A chat
          *  has neither. */}
        {!project ? null : startsInWorktree ? (
          <div className="thread-start-worktree glass-chip">
            <FolderSymlink size={16} />
            <span data-tip={startsInWorktree} data-tip-overflow>{startsInWorktree}</span>
            <IconButton size="xs" label={`Leave ${startsInWorktree}`} tip="Start in the project instead" onClick={() => onSetWorktree(false)}><X size={14} /></IconButton>
          </div>
        ) : (<>
        <div className="thread-start-field" ref={branchRef}>
          <MenuTrigger ref={branchTrigger} variant="field" tone={unreadable ? "danger" : undefined} icon={unreadable ? <CircleAlert size={14} /> : <GitBranch size={14} />} aria-label={`Starting branch: ${branchLabel}${branch?.create ? " (new)" : ""}`} aria-haspopup="listbox" aria-expanded={branchesOpen} aria-disabled={!workspaceId || undefined} tabIndex={workspaceId ? undefined : -1} data-tip={!workspaceId ? "Starts from the project's current branch" : unreadable ? branches.message : undefined} onClick={() => { if (workspaceId) setBranchesOpen(!branchesOpen); }}>
            <span>{branchLabel}</span>
            {branch?.create && <Chip variant="tag">new</Chip>}
          </MenuTrigger>
          {branchesOpen && (
            <BranchMenu
              menuRef={branchMenu}
              branches={branches}
              selected={selected}
              onPick={(name, create) => {
                setBranchesOpen(false);
                /** The branch the checkout is already on asks for nothing, so nothing is moved onto it. */
                onSelectBranch(!create && name === current ? null : name, create);
              }}
            />
          )}
        </div>

        <WorktreeField worktree={worktree} choices={worktreeChoices} onSetWorktree={onSetWorktree} onStartIn={onStartInWorktree} />
        </>)}
        <CoordinatorToggle coordinator={coordinator} onSetCoordinator={onSetCoordinator} />
      </div>
    </div>
  );
}
