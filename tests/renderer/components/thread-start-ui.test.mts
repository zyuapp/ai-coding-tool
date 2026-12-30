import { dom, mount, query, item } from "../../support/renderer-dom.mts";
import assert from "node:assert/strict";
import { test } from "vitest";

import React, { act } from "react";

import type { StartPlace } from "../../../src/application/computers.ts";
import type { BranchesResult } from "../../../src/contracts/ipc.ts";

const branches: BranchesResult = { status: "available", branches: ["main", "fix-loader", "feature-x"], remotes: ["origin/main"], current: "main" };
function fakeDesktop() {
  return { branches: async () => branches } as unknown as typeof window.desktop;
}

const here = (projects: StartPlace["projects"]): StartPlace[] => [{ host: null, projects }];

/** A group's name, from its label or the heading it is labelled by. */
const groupName = (group: Element) => group.getAttribute("aria-label") ?? document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent ?? null;

/** The start options with the project list's open state held the way the workspace holds it. */
async function heldStartOptions() {
  const { ThreadStartOptions } = await import("../../../src/renderer/components/ThreadStartOptions.tsx");
  return function Held(props: Omit<React.ComponentProps<typeof ThreadStartOptions>, "projectsOpen" | "onSetProjectsOpen">) {
    const [open, setOpen] = React.useState(false);
    return React.createElement(ThreadStartOptions, { ...props, projectsOpen: open, onSetProjectsOpen: setOpen });
  };
}

test("the start options say where a thread begins, and searching narrows the branches", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  type StartOptionsProps = React.ComponentProps<typeof ThreadStartOptions>;
  const chosen: {
    project: Array<string | undefined>;
    branch: Array<string | null | { name: string | null; create: true }>;
    worktree: boolean[];
  } = { project: [], branch: [], worktree: [] };
  const projects = [{ id: "project-a", root: "/repo/ai-coding-tool" }, { id: "project-b", root: "/repo/just-speak" }];
  const options = (branch: StartOptionsProps["branch"], worktree: boolean) => React.createElement(ThreadStartOptions, {
    places: here(projects),
    projectId: "project-a",
    workspaceId: "workspace-a",
    branch,
    worktree,
    onSelectProject: (id) => { chosen.project.push(id); },
    onAddProject() {},
    onSelectBranch: (name, create) => { chosen.branch.push(create ? { name, create } : name); },
    onSetWorktree: (on) => { chosen.worktree.push(on); },
    coordinator: false,
    onSetCoordinator() {},
  });

  const view = await mount(options(null, false));
  const project = query<HTMLButtonElement>(view.container, 'button[aria-label^="Project: "]');
  assert.equal(project.textContent, "ai-coding-tool", "a local-only picker names just the selected project");
  assert.match(query(view.container, 'button[aria-label^="Starting branch: "]').textContent, /main/, "and so is the branch the checkout is on");
  assert.equal(project.getAttribute("aria-label"), "Project: ai-coding-tool", "the picker's name carries its value");
  assert.equal(query(view.container, 'button[aria-label^="Starting branch: "]').getAttribute("aria-label"), "Starting branch: main");
  const worktreeToggle = query<HTMLButtonElement>(view.container, ".thread-start-toggle");
  assert.equal(worktreeToggle.textContent, "Worktree");
  assert.equal(worktreeToggle.getAttribute("aria-pressed"), "false", "a worktree is only ever asked for");
  assert.equal(query(view.container, ".thread-start-coordinator").getAttribute("aria-pressed"), "false", "a thread starts without a role");

  await act(async () => { project.click(); });
  const projectSearch = query<HTMLInputElement>(view.container, 'input[aria-label="Search projects"]');
  assert.equal(document.activeElement, projectSearch, "the project search takes focus when it opens");
  assert.deepEqual([...view.container.querySelectorAll('[role="option"]')].map((option) => option.textContent), ["No project", "ai-coding-tool", "just-speak"], "no project leads the list");
  assert.equal(query(view.container, '[role="listbox"]').textContent, "No projectai-coding-tooljust-speak", "local-only projects form a plain list");
  await act(async () => {
    item(Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")).set!.call(projectSearch, "speak");
    projectSearch.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true }));
  });
  const projectOptions = [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  assert.deepEqual(projectOptions.map((option) => option.textContent), ["just-speak"], "searching narrows the projects");
  await act(async () => { item(projectOptions[0]).click(); });
  assert.deepEqual([...chosen.project], ["project-b"]);

  await act(async () => { query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]').click(); });
  assert.ok(view.container.querySelector('input[aria-label="Search branches"]'), "the branch list is searchable");
  const branchOptions = [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  assert.deepEqual(branchOptions.map((option) => option.textContent), ["main", "fix-loader", "feature-x"], "every local branch is offered, newest first");
  await act(async () => { item(branchOptions.find((option) => option.textContent === "fix-loader")).click(); });
  assert.deepEqual([...chosen.branch], ["fix-loader"]);

  await act(async () => { query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]').click(); });
  const reopened = [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  await act(async () => { item(reopened.find((option) => option.textContent === "main")).click(); });
  assert.deepEqual([...chosen.branch], ["fix-loader", null], "the branch the checkout is already on asks for nothing");

  await view.render(options({ name: "fix-loader", create: false }, false));
  const branchTrigger = query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]');
  assert.match(branchTrigger.textContent, /fix-loader/);
  await act(async () => { query<HTMLButtonElement>(view.container, ".thread-start-toggle").click(); });
  assert.deepEqual(chosen.worktree, [true]);

  await act(async () => { branchTrigger.click(); });
  const branchSearch = query<HTMLInputElement>(view.container, 'input[aria-label="Search branches"]');
  assert.equal(document.activeElement, branchSearch, "the branch search takes focus when it opens");
  await act(async () => { branchSearch.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(view.container.querySelector(".branch-menu"), null, "Escape closes the branch list");
  assert.equal(document.activeElement, branchTrigger, "closing the list returns focus to its trigger");

  await act(async () => { branchTrigger.click(); });
  await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(view.container.querySelector(".branch-menu"), null, "one outside pointer press closes the branch list");
  assert.equal(document.activeElement, branchTrigger);
  await view.unmount();
});

test("asking for the project list again while it is open starts its search afresh", async () => {
  const { ThreadStartOptions } = await import("../../../src/renderer/components/ThreadStartOptions.tsx");
  window.desktop = fakeDesktop();
  const options = (projectsToken: number) => React.createElement(ThreadStartOptions, {
    places: here([{ id: "project-a", root: "/repo/ai-coding-tool" }, { id: "project-b", root: "/repo/just-speak" }]),
    projectId: "project-a",
    projectsOpen: true,
    projectsToken,
    onSetProjectsOpen() {},
    branch: null,
    worktree: false,
    onSelectProject() {},
    onAddProject() {},
    onSelectBranch() {},
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator() {},
  });
  const view = await mount(options(1));
  const search = () => query<HTMLInputElement>(view.container, 'input[aria-label="Search projects"]');
  await act(async () => {
    item(Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")).set!.call(search(), "speak");
    search().dispatchEvent(new dom.window.InputEvent("input", { bubbles: true }));
  });
  await act(async () => { item(view.container.querySelector<HTMLButtonElement>('[role="option"]')).focus(); });

  await view.render(options(2));
  assert.equal(search().value, "");
  assert.equal(document.activeElement, search());
  await view.unmount();
});

test("no project makes a chat, which is left only with whether it coordinates", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const chosen: Array<string | undefined> = [];
  const coordinating: boolean[] = [];
  const projects = [{ id: "project-a", root: "/repo/ai-coding-tool" }, { id: "project-b", root: "/repo/just-speak" }];
  const options = (projectId: string | null, offered = projects) => React.createElement(ThreadStartOptions, {
    places: here(offered),
    projectId,
    branch: null,
    worktree: false,
    onSelectProject: (id) => { chosen.push(id); },
    onAddProject() {},
    onSelectBranch() {},
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator: (on) => { coordinating.push(on); },
  });
  const rows = () => [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  const open = async () => { await act(async () => { query<HTMLButtonElement>(view.container, 'button[aria-label^="Project: "]').click(); }); };

  const view = await mount(options("project-a"));
  await open();
  await act(async () => { item(rows()[0]).click(); });
  assert.deepEqual([...chosen], [undefined], "no project leaves the project behind");
  chosen.length = 0;

  await view.render(options(null));
  assert.deepEqual([...view.container.querySelectorAll(".thread-start button")].map((button) => button.textContent), ["No project", "Coordinator"], "a chat has no branch or checkout to answer for");
  await open();
  assert.equal(rows()[0]?.getAttribute("aria-selected"), "true");
  await act(async () => { item(rows()[0]).click(); });
  assert.deepEqual([...chosen], [undefined], "picking the chat it already is still answers the pick");
  await open();
  await act(async () => { item(rows()[1]).click(); });
  assert.deepEqual([...chosen], [undefined, "project-a"], "picking a project turns the chat into work");

  await view.render(options(null, []));
  assert.deepEqual([...view.container.querySelectorAll(".thread-start button")].map((button) => button.textContent), ["Add project", "Coordinator"], "with nowhere to work there is no project to pick, only one to add");
  await act(async () => { query<HTMLButtonElement>(view.container, ".thread-start-coordinator").click(); });
  assert.deepEqual(coordinating, [true]);
  await view.unmount();
});

test("a new thread's empty transcript asks for work only once the threads are read", async () => {
  const { TimelineEmptyState } = await import("../../../src/renderer/components/TimelineEmptyState.tsx");
  const provide = (props: React.ComponentProps<typeof TimelineEmptyState>) => React.createElement(TimelineEmptyState, props);
  const view = await mount(provide({ restored: true, engineLabel: "Claude" }));
  assert.equal(query(view.container, ".empty-state h2").textContent, "What should Claude work on?");
  await view.render(provide({ restored: false, engineLabel: "Claude" }));
  assert.equal(view.container.querySelector(".empty-state h2"), null, "nothing is asked before the threads are read");
  assert.equal(query(view.container, '.empty-state[role="status"]').textContent, "Loading threads…");
  await view.unmount();
});

test("the drafted project is shown wherever it sits in the list", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const projects = [{ id: "local", root: "/mac/ai-coding-tool" }, { id: "remote", root: "/linux/just-speak" }];
  const view = await mount(React.createElement(ThreadStartOptions, {
    places: here(projects),
    projectId: "remote",
    branch: null,
    worktree: false,
    onSelectProject() {},
    onAddProject() {},
    onSelectBranch() {},
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator() {},
  }));
  assert.match(query(view.container, ".thread-start-field button").textContent, /just-speak/, "a draft in a later project still names it");
  await view.unmount();
});

test("a branch the repository does not have is offered as one to create", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  type StartOptionsProps = React.ComponentProps<typeof ThreadStartOptions>;
  const chosen: Array<{ name: string | null; create: boolean | undefined }> = [];
  const options = (branch: StartOptionsProps["branch"]) => React.createElement(ThreadStartOptions, {
    places: here([{ id: "project-a", root: "/repo/ai-coding-tool" }]),
    projectId: "project-a",
    workspaceId: "workspace-a",
    branch,
    worktree: false,
    onSelectProject() {},
    onAddProject() {},
    onSelectBranch: (name, create) => { chosen.push({ name, create }); },
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator() {},
  });

  const view = await mount(options(null));
  await act(async () => { query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]').click(); });
  const search = query<HTMLInputElement>(view.container, 'input[aria-label="Search branches"]');
  const setValue = item(Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")).set;
  const type = async (text: string) => {
    await act(async () => {
      item(setValue).call(search, text);
      search.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true }));
    });
  };

  await type("main");
  assert.equal(
    [...view.container.querySelectorAll('[role="option"]')].some((option) => /Create branch/.test(option.textContent)),
    false,
    "a name the repository already has is a branch to pick, not one to make",
  );

  await type("loader-fix");
  const creating = item([...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((option) => /Create branch/.test(option.textContent)));
  assert.match(creating.textContent, /loader-fix/);
  await act(async () => { creating.click(); });
  assert.deepEqual(chosen, [{ name: "loader-fix", create: true }]);

  await view.render(options({ name: "loader-fix", create: true }));
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]');
  assert.match(trigger.textContent, /loader-fix/);
  assert.match(trigger.textContent, /new/, "a branch yet to exist says so");
  await view.unmount();
});

test("a project search keeps what the query names, by name, path, and computer", async () => {
  const { matchProjects } = await import("../../../src/renderer/components/ThreadStartOptions.tsx");
  const projects = [
    { id: "a", root: "/repo/ai-coding-tool" },
    { id: "b", root: "/repo/just-speak", name: "Speaker" },
  ];

  assert.deepEqual(matchProjects(projects, ""), projects);
  assert.deepEqual(matchProjects(projects, "   "), projects, "an empty search is not a filter");
  assert.deepEqual(matchProjects(projects, "SPEAK").map((project) => project.id), ["b"], "case never decides a match");
  assert.deepEqual(matchProjects(projects, "just").map((project) => project.id), ["b"], "the path is matched as well as the name");
  assert.deepEqual(matchProjects(projects, "nope"), []);
  assert.deepEqual(matchProjects(projects, "  STUDIO  ", "Studio Mac"), projects, "a computer's name finds everything on it");
});

const press = async (key: string) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key })); }); };

async function search(container: HTMLElement, text: string) {
  const field = query<HTMLInputElement>(container, 'input[aria-label="Search projects"]');
  await act(async () => {
    item(Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")).set!.call(field, text);
    field.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true }));
  });
}

test("with computers paired the picker opens on the draft's computer, and the arrows go from computers into projects and back", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  /** Two computers with the same folder know it by one id. */
  const shared = { id: "/repo/shared", root: "/repo/shared" };
  const places: StartPlace[] = [
    { host: null, projects: [shared, { id: "another", root: "/repo/another" }] },
    { host: { id: "air", name: "Air", offline: false }, projects: [{ id: "zeta", root: "/repo/zeta" }, shared] },
    { host: { id: "studio", name: "Studio Mac", offline: true }, projects: [] },
  ];
  const chosen: Array<[string | undefined, string | undefined]> = [];
  const added: Array<string | undefined> = [];
  const options = (computerId: string | null) => React.createElement(ThreadStartOptions, {
    places, projectId: shared.id, computerId, recentProjectIds: ["another", "zeta"], branch: null, worktree: false,
    onSelectProject: (...picked) => { chosen.push([picked[0], picked[1]]); },
    onAddProject: (computer) => { added.push(computer); },
    onSelectBranch() {}, onSetWorktree() {}, coordinator: false, onSetCoordinator() {},
  });
  const view = await mount(options("air"));
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label="Project: shared on Air"]');
  const open = async () => { await act(async () => { trigger.click(); }); };
  const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent;
  const shown = () => [...view.container.querySelectorAll('.thread-start-projects [role="option"]')].map((row) => row.getAttribute("aria-label"));

  await open();
  assert.equal(focused(), "Air");
  assert.deepEqual(shown(), ["No project on Air", "zeta on Air", "shared on Air", "zeta on Air"], "with that computer's own recent projects above its list");
  await press("ArrowRight");
  assert.equal(focused(), "shared on Air", "the draft's project is where the projects are entered");
  await press("ArrowLeft");
  assert.equal(focused(), "Air");
  await press("ArrowDown");
  assert.equal(focused(), "Studio Mac");
  assert.match(query(view.container, ".thread-start-projects").textContent, /Offline/);
  await press("ArrowRight");
  assert.equal(focused(), "Studio Mac", "a computer that is away has nothing to go into");
  await press("ArrowDown");
  assert.equal(focused(), "This computer", "the computers wrap");
  await press("ArrowRight");
  assert.equal(focused(), "another on This computer", "the same id on another computer is not the draft's project");
  await press("ArrowDown");
  await press("ArrowDown");
  assert.equal(focused(), "shared on This computer");
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  assert.deepEqual(chosen, [[shared.id, "this"]], "a pick names its computer, which the id alone cannot");

  await open();
  await act(async () => { query<HTMLButtonElement>(view.container, ".thread-start-add-project").click(); });
  assert.deepEqual(added, ["air"]);

  await open();
  await press("s");
  assert.equal(focused(), "Search projects", "typing on a computer starts a search");
  await search(view.container, "shared");
  const rows = () => [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')].map((row) => row.getAttribute("aria-label"));
  assert.deepEqual(rows(), ["No project on This computer", "shared on This computer", "Add project on This computer", "No project on Air", "shared on Air", "Add project on Air"], "and looks on every computer");
  await search(view.container, "AIR");
  assert.deepEqual(rows(), ["No project on Air", "shared on Air", "zeta on Air", "Add project on Air"], "a computer's name finds everything on it");
  await search(view.container, "missing");
  assert.equal(query(view.container, ".thread-start-empty").textContent, "No project matches");
  await search(view.container, "");
  assert.equal(focused(), "Search projects", "emptying the search leaves the caret in it");
  await press("ArrowDown");
  assert.equal(focused(), "Air");
  await view.unmount();
});

test("a paired computer with no projects is one to start on", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const picked: Array<[string | undefined, string | undefined]> = [];
  const options = (offline: boolean) => React.createElement(ThreadStartOptions, {
    places: [{ host: null, projects: [] }, { host: { id: "agent", name: "agent-1", offline }, projects: [] }], projectId: null, computerId: "agent", branch: null, worktree: false,
    onSelectProject: (id, computer) => { picked.push([id, computer]); },
    onAddProject() {}, onSelectBranch() {}, onSetWorktree() {}, coordinator: false, onSetCoordinator() {},
  });
  const view = await mount(options(false));
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label="Project: No project on agent-1"]');
  await act(async () => { trigger.click(); });
  await press("ArrowRight");
  const row = document.activeElement as HTMLButtonElement;
  assert.equal(row.getAttribute("aria-label"), "No project on agent-1");
  assert.equal(row.getAttribute("aria-selected"), "true");
  await act(async () => { row.click(); });
  assert.deepEqual(picked, [[undefined, "agent"]]);
  await view.render(options(true));
  assert.equal(query(trigger, ".host-mark.offline").textContent, "agent-1", "a draft for a computer that went away still names it");
  await view.unmount();
});

test("a branch search keeps what the query names, and everything when it is empty", async () => {
  const { matchBranches, newBranchName } = await import("../../../src/renderer/components/BranchMenu.tsx");
  const branches = ["main", "fix-loader", "feature-x", "Fix-Encoding"];

  assert.deepEqual(matchBranches(branches, ""), branches);
  assert.deepEqual(matchBranches(branches, "   "), branches, "an empty search is not a filter");
  assert.deepEqual(matchBranches(branches, "fix"), ["fix-loader", "Fix-Encoding"], "case never decides a match");
  assert.deepEqual(matchBranches(branches, "load"), ["fix-loader"], "a fragment anywhere in the name is enough");
  assert.deepEqual(matchBranches(branches, "nope"), []);

  assert.equal(newBranchName(branches, "nope"), "nope");
  assert.equal(newBranchName(branches, "  spaced  "), "spaced", "a name is what the query says, trimmed");
  assert.equal(newBranchName(branches, "main"), null, "a branch that exists is picked rather than made");
  assert.equal(newBranchName(branches, "   "), null);
});

test("a branch picker that cannot read branches yet says where the thread starts instead", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const options = (workspaceId?: string) => React.createElement(ThreadStartOptions, {
    places: here([{ id: "project-a", root: "/repo/ai-coding-tool" }]),
    projectId: "project-a",
    ...(workspaceId ? { workspaceId } : {}),
    branch: null,
    worktree: false,
    onSelectProject() {},
    onAddProject() {},
    onSelectBranch() {},
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator() {},
  });
  const unread = await mount(options());
  const picker = query<HTMLButtonElement>(unread.container, 'button[aria-label^="Starting branch: "]');
  assert.equal(picker.getAttribute("aria-disabled"), "true");
  assert.equal(picker.tabIndex, -1, "Tab skips a picker that has nothing to offer");
  assert.ok(picker.dataset.tip);
  await act(async () => { picker.click(); });
  assert.equal(picker.getAttribute("aria-expanded"), "false", "a click opens nothing");
  await unread.unmount();

  const read = await mount(options("workspace-a"));
  assert.equal(query(read.container, 'button[aria-label^="Starting branch: "]').dataset.tip, undefined);
  assert.equal(query<HTMLButtonElement>(read.container, 'button[aria-label^="Starting branch: "]').tabIndex, 0);
  await read.unmount();
});

test("a branch list that cannot be read says so on the picker, which still opens to the reason", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = { branches: async () => ({ status: "error", message: "not a git repository" }) } as unknown as typeof window.desktop;
  const view = await mount(React.createElement(ThreadStartOptions, {
    places: here([{ id: "project-a", root: "/repo/ai-coding-tool" }]),
    projectId: "project-a",
    workspaceId: "workspace-a",
    branch: null,
    worktree: false,
    onSelectProject() {},
    onAddProject() {},
    onSelectBranch() {},
    onSetWorktree() {},
    coordinator: false,
    onSetCoordinator() {},
  }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const picker = query<HTMLButtonElement>(view.container, 'button[aria-label^="Starting branch: "]');
  assert.equal(picker.textContent, "Branches unavailable");
  assert.equal(picker.dataset.tone, "danger");
  assert.equal(picker.dataset.tip, "not a git repository");
  await act(async () => { picker.click(); });
  assert.equal(query(view.container, '.branch-menu-empty[data-tone="danger"]').textContent, "not a git repository");
  await view.unmount();
});

test("the project picker leads with recent projects until a search starts", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const projects = [{ id: "alpha", root: "/repo/alpha" }, { id: "beta", root: "/repo/beta" }, { id: "gamma", root: "/repo/gamma" }];
  const chosen: Array<string | undefined> = [];
  const options = (recentProjectIds: string[], extra: Partial<React.ComponentProps<typeof ThreadStartOptions>> = {}) => React.createElement(ThreadStartOptions, {
    places: here(projects), projectId: "gamma", recentProjectIds, branch: null, worktree: false,
    onSelectProject: (id) => { chosen.push(id); },
    onAddProject() {},
    onSelectBranch() {}, onSetWorktree() {}, coordinator: false, onSetCoordinator() {},
    ...extra,
  });
  const view = await mount(options(["gamma", "removed", "alpha"]));
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label^="Project: "]');
  await act(async () => { trigger.click(); });
  const groups = () => [...view.container.querySelectorAll('[role="group"]')].map(groupName);
  const rows = () => [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  assert.deepEqual(groups(), ["Recent", "All projects"], "recent projects sit above every project, which is named apart from them");
  assert.deepEqual([...view.container.querySelectorAll(".thread-start-popover .menu-group-label")].map((heading) => heading.textContent), ["Recent", "All projects"]);
  assert.deepEqual(rows().map((row) => row.textContent), ["No project", "gamma", "alpha", "alpha", "beta", "gamma"], "a project gone from the list is skipped, and recent ones stay in their own group");
  assert.deepEqual(rows().filter((row) => row.getAttribute("aria-selected") === "true").map((row) => row.textContent), ["gamma", "gamma"], "the selected project is marked wherever it appears");
  await act(async () => { item(rows()[2]).click(); });
  assert.deepEqual(chosen, ["alpha"], "a recent row picks its project");

  await act(async () => { trigger.click(); });
  const search = query<HTMLInputElement>(view.container, 'input[aria-label="Search projects"]');
  await act(async () => {
    item(Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")).set!.call(search, "a");
    search.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true }));
  });
  assert.deepEqual(groups(), [], "searching hides Recent");
  assert.deepEqual(rows().map((row) => row.textContent), ["alpha", "beta", "gamma"]);

  await view.render(options(["removed"]));
  await act(async () => { trigger.click(); });
  await act(async () => { trigger.click(); });
  assert.deepEqual(groups(), [], "no recent project that still exists leaves no Recent group");
  assert.equal(query(view.container, '[role="listbox"]').textContent, "No projectalphabetagamma");

  await view.render(options(["alpha", "twin"], { places: here([...projects, { id: "twin", root: "/other/alpha" }]) }));
  await act(async () => { trigger.click(); });
  await act(async () => { trigger.click(); });
  assert.deepEqual(rows().slice(1, 3).map((row) => [row.textContent, row.getAttribute("aria-label")]), [["alpharepo", "alpha in repo"], ["alphaother", "alpha in other"]], "projects named alike on one computer show their parent folder");
  assert.equal(rows()[5]?.textContent, "beta", "a unique name stays plain");
  await view.unmount();
});

test("the project picker ends with adding a project, and with none to pick the start options offer adding one", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  let added = 0;
  const chosen: Array<string | undefined> = [];
  const options = (projects: Array<{ id: string; root: string }>) => React.createElement(ThreadStartOptions, {
    places: here(projects), projectId: null, branch: null, worktree: false,
    onSelectProject: (id) => { chosen.push(id); },
    onAddProject: () => { added++; },
    onSelectBranch() {}, onSetWorktree() {}, coordinator: false, onSetCoordinator() {},
  });
  const view = await mount(options([{ id: "project-a", root: "/repo/ai-coding-tool" }]));
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label^="Project: "]');
  await act(async () => { trigger.click(); });
  const add = query<HTMLButtonElement>(view.container, ".thread-start-popover .thread-start-add-project");
  assert.equal(add.textContent, "Add project…");
  assert.equal(add.closest('[role="listbox"]'), null, "an action, not one of the projects to pick");
  await act(async () => { add.click(); });
  assert.equal(added, 1);
  assert.deepEqual(chosen, [], "adding picks no project of its own");
  assert.equal(trigger.getAttribute("aria-expanded"), "false", "the picker closes");

  await view.render(options([]));
  const button = item([...view.container.querySelectorAll<HTMLButtonElement>(".thread-start button")].find((candidate) => candidate.textContent === "Add project"));
  await act(async () => { button.click(); });
  assert.equal(added, 2);
  await view.unmount();
});

test("with checkouts the project already has, the worktree control picks none, a new one, or one of them", async () => {
  const ThreadStartOptions = await heldStartOptions();
  window.desktop = fakeDesktop();
  const toggled: boolean[] = [];
  const startedIn: string[] = [];
  const options = (worktree: boolean) => React.createElement(ThreadStartOptions, {
    places: here([{ id: "project-a", root: "/repo/ai-coding-tool" }]), projectId: "project-a", workspaceId: "workspace-a", branch: null, worktree,
    onSelectProject() {}, onAddProject() {}, onSelectBranch() {},
    onSetWorktree: (on) => { toggled.push(on); },
    worktreeChoices: [{ id: "wt-loader", name: "loader-fix", branch: "fix-loader" }, { id: "wt-old", name: "spike", branch: null }],
    onStartInWorktree: (id) => { startedIn.push(id); },
    coordinator: false, onSetCoordinator() {},
  });
  const view = await mount(options(false));
  assert.equal(view.container.querySelector(".thread-start-toggle[aria-pressed]:not(.thread-start-coordinator)"), null, "the toggle gives way to a picker");
  const trigger = query<HTMLButtonElement>(view.container, 'button[aria-label^="Worktree: "]');
  assert.equal(trigger.getAttribute("aria-label"), "Worktree: None");
  assert.equal(trigger.textContent, "Worktree");

  await act(async () => { trigger.click(); });
  const listbox = query(view.container, '[role="listbox"][aria-label="Worktree"]');
  assert.deepEqual([...listbox.querySelectorAll('[role="option"]')].map((option) => [option.textContent, option.getAttribute("aria-selected")]), [
    ["No worktree", "true"],
    ["New worktree", "false"],
    ["loader-fixfix-loader", "false"],
    ["spikeDetached", "false"],
  ]);
  assert.deepEqual([...listbox.querySelectorAll('[role="group"]')].map(groupName), ["Existing worktrees"]);
  const option = (name: string) => item([...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((candidate) => candidate.textContent?.startsWith(name)));

  await act(async () => { option("loader-fix").click(); });
  assert.deepEqual(startedIn, ["wt-loader"]);
  assert.equal(trigger.getAttribute("aria-expanded"), "false", "choosing closes the picker");

  await act(async () => { trigger.click(); });
  await act(async () => { option("No worktree").click(); });
  assert.deepEqual(toggled, [], "choosing what is already chosen asks for nothing");

  await act(async () => { trigger.click(); });
  await act(async () => { option("New worktree").click(); });
  assert.deepEqual(toggled, [true]);

  await view.render(options(true));
  const on = query<HTMLButtonElement>(view.container, 'button[aria-label^="Worktree: "]');
  assert.equal(on.getAttribute("aria-label"), "Worktree: New worktree");
  assert.equal(on.textContent, "New worktree");
  await act(async () => { on.click(); });
  await act(async () => { option("No worktree").click(); });
  assert.deepEqual(toggled, [true, false]);
  await view.unmount();
});
