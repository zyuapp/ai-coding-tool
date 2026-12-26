import assert from "node:assert/strict";
import { rankedThread } from "../../src/domain/thread-storage.ts";
import { test } from "vitest";
import {
  desktopAccelerator,
  displayShortcut,
  formatShortcut,
  keystrokeOf,
  parseShortcut,
  FIXED_SHORTCUTS,
  resolveShortcuts,
  SHORTCUT_ACTIONS,
  shortcutFor,
  shortcutProblem,
  shortcutSettings,
  withShortcut,
  type KeyInput,
} from "../../src/domain/shortcuts.ts";
import { reduce, shortcutCommands, type WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import { dockFor, dockOwner, emptyWorkspaceState, type WorkspaceState } from "../../src/application/workspace-state.ts";
import { THREAD_START_PROJECT_MENU } from "../../src/application/state/dialogs.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";

function input(code: string, { key = "", meta = false, control = false, alt = false, shift = false }: Partial<Omit<KeyInput, "code">> = {}): KeyInput {
  return { key, code, meta, control, alt, shift };
}

function workspace(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return { ...emptyWorkspaceState(), ...overrides };
}

function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return rankedThread({
    id,
    title: id,
    engine: "claude",
    executionPolicy: "confirm",
    messages: [],
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: 1 },
    updatedAt: 1,
    createdAt: 1,
    ...overrides,
  });
}

function run(state: WorkspaceState, inputs: WorkspaceInput[]) {
  return inputs.reduce((current, next) => reduce(current, next).state, state);
}

test("a keystroke is read from the physical key, so a layout cannot change what it means", () => {
  assert.deepEqual(
    keystrokeOf(input("KeyN", { key: "˜", meta: true, alt: true }), true),
    { key: "N", mod: true, ctrl: false, alt: true, shift: false },
    "⌥ turns N into a dead key on macOS, and the binding is still N",
  );
  assert.equal(formatShortcut(keystrokeOf(input("Comma", { key: ",", meta: true }), true)!), "Mod+,");
  assert.equal(formatShortcut(keystrokeOf(input("Digit1", { key: "1", meta: true }), true)!), "Mod+1");
  assert.equal(formatShortcut(keystrokeOf(input("ArrowLeft", { key: "ArrowLeft", meta: true, alt: true }), true)!), "Mod+Alt+ArrowLeft");

  assert.equal(keystrokeOf(input("KeyB", { control: true }), true)!.mod, false, "on macOS the command key is ⌘");
  assert.equal(keystrokeOf(input("KeyB", { control: true }), false)!.mod, true, "and Ctrl everywhere else");

  assert.equal(keystrokeOf(input("MetaLeft", { key: "Meta", meta: true }), true), null, "a modifier on its own is no keystroke");
});

test("a binding survives being written down and read back", () => {
  for (const action of SHORTCUT_ACTIONS) {
    const stroke = parseShortcut(action.defaultBinding);
    assert.ok(stroke, `${action.id} has a readable default`);
    assert.equal(formatShortcut(stroke), action.defaultBinding, `${action.id} is written the way it parses`);
    assert.equal(shortcutProblem(action.defaultBinding), null, `${action.id} is bindable`);
  }
  assert.equal(parseShortcut("Mod+Mod+N"), null);
  assert.equal(parseShortcut("Meta+N"), null);
  assert.equal(parseShortcut(""), null);
  assert.equal(parseShortcut(42), null);
});

test("a shortcut has to carry a modifier, and cannot take what the desktop keeps", () => {
  assert.ok(shortcutProblem("N"), "a bare key would swallow typing");
  assert.ok(shortcutProblem("Shift+N"), "and so would a shifted one");
  assert.equal(shortcutProblem("Alt+N"), null);
  assert.ok(shortcutProblem("Mod+Q"), "quitting stays the desktop's");
  assert.equal(shortcutProblem("Mod+Shift+Q"), null, "only ⌘Q itself is spoken for");
  assert.ok(shortcutProblem("Mod+Tab"), "and so does switching windows");
});

test("a keystroke belongs to one action, so binding it takes it from whoever held it", () => {
  const stolen = withShortcut({}, "run.allow", "Mod+Shift+D");
  assert.deepEqual(stolen, { "run.allow": "Mod+Shift+D", "run.deny": null }, "⇧⌘D left the answer it used to give");

  const settings = shortcutSettings(stolen);
  assert.equal(settings.find((setting) => setting.id === "run.deny")!.binding, null);
  assert.equal(settings.find((setting) => setting.id === "run.deny")!.changed, true);

  const restored = withShortcut(stolen, "run.allow", "Mod+Shift+A");
  assert.deepEqual(restored, { "run.deny": null }, "a binding back at its default is no longer worth storing");
  assert.deepEqual(withShortcut(restored, "run.deny", "Mod+Shift+D"), {}, "and neither is the one that took it back");
});

test("the keystrokes the app answers on its own are not on offer", () => {
  assert.equal(SHORTCUT_ACTIONS.some((action) => FIXED_SHORTCUTS.some((fixed) => fixed.action === action.id)), false);
  assert.ok(shortcutProblem("Mod+F"), "finding is the app's own");
  assert.ok(shortcutProblem("Mod+1"), "and so is the first panel tab");
});

test("only bound, unclaimed keystrokes reach the matcher", () => {
  const bindings = resolveShortcuts({ "run.allow": null });
  assert.equal(bindings.some((binding) => binding.action === "run.allow"), false);

  assert.equal(shortcutFor(bindings, parseShortcut("Mod+W")!, "any")!.action, "tab.close");
  assert.equal(shortcutFor(bindings, parseShortcut("Mod+R")!, "any"), undefined, "reloading is a page's keystroke");
  assert.equal(shortcutFor(bindings, parseShortcut("Mod+R")!, "browser")!.action, "page.reload");
  assert.equal(shortcutFor(bindings, parseShortcut("Mod+W")!, "browser")!.action, "tab.close", "the rest work inside a page too");
  assert.equal(shortcutFor(bindings, parseShortcut("Mod+Alt+B")!, "any")!.action, "dock.toggle", "the panel answers a second keystroke of its own");

  const shared = resolveShortcuts({ "run.deny": "Mod+W" });
  assert.deepEqual(shared.filter((binding) => binding.binding === "Mod+W").map((binding) => binding.action), ["tab.close"], "a fixed keystroke is not one an override can take");
});

test("a keystroke means whatever the user could have clicked", () => {
  const state = workspace({ threads: [thread("a"), thread("b")], currentId: "a", draftProjectId: null });
  assert.deepEqual(shortcutCommands({ ...state, keyboardTab: "agents" }, "slot-3", "any"), [{ type: "view.select-dock-index", index: 2 }]);
  assert.deepEqual(shortcutCommands({ ...state, keyboardTab: "agents" }, "slot-9", "any"), [{ type: "view.select-dock-index", index: -1 }]);
  assert.deepEqual(shortcutCommands(state, "nav.back", "any"), [{ type: "view.go-back" }]);
  assert.deepEqual(shortcutCommands(state, "nav.back", "browser"), [{ type: "browser.go", delta: -1 }], "inside a page, back is the page's own");
  assert.deepEqual(shortcutCommands(state, "sidebar.toggle", "any"), [{ type: "view.set-sidebar-open", open: false }]);
  assert.deepEqual(shortcutCommands(state, "settings.toggle", "any"), [{ type: "view.set-settings-open", open: true }]);
  assert.deepEqual(shortcutCommands(state, "app.check-for-updates", "any"), [{ type: "app.check-for-updates" }]);
  assert.deepEqual(shortcutCommands(state, "app.open-source-licenses", "any"), [{ type: "app.open-source-licenses" }]);
  assert.deepEqual(shortcutCommands(state, "nothing.at.all", "any"), [], "an action the app does not have asks for nothing");

  const inProject = workspace({ threads: [thread("a", { projectId: "p1" })], currentId: "a" });
  assert.deepEqual(shortcutCommands(inProject, "thread.new", "any"), [{ type: "task.new", projectId: "p1" }], "a new thread starts where the last one was");
});

test("a new thread can open on its project picker, which closes once the thread is left", () => {
  const state = workspace({ threads: [thread("a", { projectId: "p1" }), thread("b")], currentId: "a" });
  const picking = reduce(state, { type: "view.shortcut", action: "thread.new-pick-project", surface: "any" }).state;
  assert.equal(picking.currentId, null);
  assert.equal(picking.draftProjectId, "p1");
  assert.equal(picking.openMenu, THREAD_START_PROJECT_MENU);
  assert.equal(reduce(picking, { type: "task.select", taskId: "b" }).state.openMenu, null);
  assert.equal(reduce(picking, { type: "task.new" }).state.openMenu, null);
  const focused = reduce(picking, { type: "view.shortcut", action: "composer.focus", surface: "any" }).state;
  assert.equal(focused.openMenu, null, "asking for the composer leaves the picker");
  assert.equal(focused.composerFocus, picking.composerFocus + 1);

  const remote = workspace({ projects: [{ id: "far", root: "/linux/app" }], threads: [thread("r", { projectId: "far" })], currentId: "r" });
  const link = { id: "linux", name: "linux", host: "linux.tail.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: remote };
  const elsewhere = { ...state, computers: { ...state.computers, paired: [link], active: "linux" } };
  const pickingThere = reduce(elsewhere, { type: "view.shortcut", action: "thread.new-pick-project", surface: "any" }).state;
  assert.equal(pickingThere.composerFocus, elsewhere.composerFocus + 1, "a thread started on another computer still opens the picker afresh here");
  assert.equal(pickingThere.openMenu, THREAD_START_PROJECT_MENU);
});

test("going back with a keystroke moves the cursor rather than recording a visit", () => {
  const state = run(workspace({ threads: [thread("a"), thread("b")] }), [
    { type: "task.select", taskId: "a" },
    { type: "task.select", taskId: "b" },
    { type: "view.shortcut", action: "nav.back", surface: "any" },
  ]);
  assert.equal(state.currentId, "a");
  assert.deepEqual(state.history, ["a", "b"], "the trail ahead survives");
  assert.equal(reduce(state, { type: "view.shortcut", action: "nav.forward", surface: "any" }).state.currentId, "b");
});

test("effort shortcuts step through the model's levels and stop at its limits", () => {
  const bindings = resolveShortcuts({});
  const up = shortcutFor(bindings, parseShortcut("Mod+Shift+ArrowUp")!, "any")!.action;
  const down = shortcutFor(bindings, parseShortcut("Mod+Shift+ArrowDown")!, "any")!.action;
  const step = (state: WorkspaceState, action: string) => reduce(state, { type: "view.shortcut", action, surface: "any" }).state;
  const draft = workspace({ draftEngine: "codex", draftModel: "gpt-6.3-astra", draftEffort: "high" });
  assert.equal(step(draft, up).draftEffort, "xhigh");
  assert.equal(step(draft, down).draftEffort, "medium");
  assert.equal(step({ ...draft, draftEffort: "persistent" }, up).draftEffort, "persistent");
  assert.equal(step({ ...draft, draftEffort: "low" }, down).draftEffort, "low");
  const main = workspace({ currentId: "a", threads: [thread("a", { model: "opus", effort: "high" })] });
  assert.equal(step(main, up).threads[0].effort, "xhigh");
  const haiku = { ...main, threads: [thread("a", { model: "haiku", effort: "high" })] };
  assert.equal(step(haiku, up), haiku);
  assert.equal(step(haiku, down), haiku);
  const chat = {
    ...main,
    keyboardTab: "chat",
    threads: [...main.threads, thread("chat", { engine: "codex", model: "gpt-6-luna", effort: "ultra" })],
    sideChats: [{ id: "chat", sourceThreadId: "a", error: null }],
  };
  const lowered = step(chat, down);
  assert.equal(lowered.threads[1].effort, "xhigh");
  assert.equal(lowered.threads[0].effort, "high");
  assert.equal(lowered.draftEffort, chat.draftEffort);
});

test("a keystroke that moves the user somewhere leaves the settings sheet behind", () => {
  const state = workspace({ threads: [thread("a"), thread("b")], currentId: "a", settingsOpen: true, history: ["a"], historyIndex: 0 });

  const started = reduce(state, { type: "view.shortcut", action: "thread.new", surface: "any" });
  assert.equal(started.state.settingsOpen, false, "a new thread is not started behind the sheet");
  assert.equal(started.state.currentId, null);

  const back = reduce(state, { type: "view.shortcut", action: "nav.back", surface: "any" });
  assert.equal(back.state.settingsOpen, false, "the thread behind the sheet is not read through it");

  const cancelled = reduce(state, { type: "view.shortcut", action: "run.cancel", surface: "any" });
  assert.equal(cancelled.state.settingsOpen, true, "stopping a run is not moving anywhere");
});

test("a new tab answers with whatever the panel is showing", () => {
  const state = workspace({ threads: [thread("a", { projectId: "p1" })], currentId: "a", projects: [{ id: "p1", root: "/repo" }] });
  const shell = reduce(state, { type: "view.shortcut", action: "tab.new", surface: "any" });
  assert.deepEqual(shell.effects.map((effect) => effect.type), ["terminal.start", "focus-window"], "with no page in front, a shell, and the keyboard with it");

  const page = run(state, [{ type: "browser.new-tab" }]);
  const second = reduce(page, { type: "view.shortcut", action: "tab.new", surface: "any" });
  assert.equal(dockFor(second.state, dockOwner(second.state)).browserTabs.length, 2, "over a page, another page");

  const closed = reduce(workspace({ settingsOpen: true }), { type: "view.shortcut", action: "tab.new", surface: "any" });
  assert.deepEqual(closed.effects, [], "settings have no tabs to add to");
});

test("a shell is asked for once: the dock's newest answers before a second is opened", () => {
  const state = workspace({ threads: [thread("a", { projectId: "p1" })], currentId: "a", projects: [{ id: "p1", root: "/repo" }] });

  const opened = reduce(state, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  assert.deepEqual(opened.effects.map((effect) => effect.type), ["terminal.start", "focus-window"], "with no shell in the dock, one is spun up");
  const shell = dockFor(opened.state, "a").terminals.at(-1);
  assert.equal(dockFor(opened.state, "a").tab, shell!.id);

  const second = run(opened.state, [{ type: "terminal.open" }]);
  const buried = run(second, [{ type: "view.open-dock-panel", panel: "agents" }]);
  const focused = reduce(buried, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  const dock = dockFor(focused.state, "a");
  assert.equal(dock.terminals.length, 2, "the shells already there are enough");
  assert.equal(dock.tab, dock.terminals.at(-1)!.id, "and the newest of them is the one in front");
  assert.equal(dock.open, true);
  assert.equal(focused.state.dockFocus?.tab, dock.terminals.at(-1)!.id, "and it has the keyboard, so the user can type in it");
  assert.ok((focused.state.dockFocus?.count ?? 0) > (buried.dockFocus?.count ?? 0), "asking again hands the keyboard over again");

  const sheet = reduce({ ...buried, settingsOpen: true }, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  assert.equal(sheet.state.settingsOpen, false, "a shell is not shown behind the settings sheet");
});

test("the shell that has the keyboard is put away when it is asked for again", () => {
  const state = workspace({ threads: [thread("a", { projectId: "p1" })], currentId: "a", projects: [{ id: "p1", root: "/repo" }] });
  const opened = reduce(state, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  const shell = dockFor(opened.state, "a").terminals.at(-1)!;
  const typing = run(opened.state, [{ type: "view.dock-keys", tab: shell.id }]);

  const away = reduce(typing, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  assert.equal(dockFor(away.state, "a").open, false, "the dock goes");
  assert.equal(away.state.composerFocus, typing.composerFocus + 1, "and the composer has the caret back");
  assert.equal(dockFor(away.state, "a").terminals.length, 1, "the shell itself stays open");

  assert.equal(away.state.keyboardTab, null, "a shell off the screen holds no keyboard");

  const back = reduce(away.state, { type: "view.shortcut", action: "terminal.focus", surface: "any" });
  assert.equal(dockFor(back.state, "a").open, true, "and asking once more brings it back");
  assert.equal(back.state.dockFocus?.tab, shell.id, "with the keyboard in it again");
});

test("a number shortcut shows the tab in that position while a panel view has the keyboard", () => {
  const opened = run(workspace({ threads: [thread("a")], currentId: "a" }), [
    { type: "view.open-dock-panel", panel: "agents" },
    { type: "view.open-dock-panel", panel: "automation" },
  ]);
  const state = { ...opened, keyboardTab: "automation" };
  assert.equal(dockFor(state, "a").tab, "automation");
  assert.equal(dockFor(reduce(state, { type: "view.shortcut", action: "slot-1", surface: "any" }).state, "a").tab, "agents");
  assert.equal(dockFor(reduce(state, { type: "view.shortcut", action: "slot-9", surface: "any" }).state, "a").tab, "automation", "the last of them, the way a browser counts");
  assert.equal(dockFor(reduce(state, { type: "view.shortcut", action: "slot-8", surface: "any" }).state, "a").tab, "automation", "a position with no tab in it does nothing");
});

test("a number shortcut opens the thread in that position when the panel has no keyboard", () => {
  const state = workspace({
    threads: [thread("a", { projectId: "p1" }), thread("b", { projectId: "p1" }), thread("c")],
    projects: [{ id: "p1", root: "/repo" }],
    currentId: "a",
  });
  assert.deepEqual(deriveView(state).threadSlots, ["a", "b", "c"], "the lists are counted top to bottom");
  assert.deepEqual(shortcutCommands(state, "slot-2", "any"), [{ type: "task.select", taskId: "b" }]);
  assert.deepEqual(shortcutCommands(state, "slot-3", "any"), [{ type: "task.select", taskId: "c" }]);
  assert.deepEqual(shortcutCommands(state, "slot-4", "any"), [], "a position with no thread in it does nothing");

  const folded = { ...state, sections: { ...state.sections, threads: false } };
  assert.deepEqual(deriveView(folded).threadSlots, [], "a folded list draws no rows, so its threads have no shortcut slot");
  assert.deepEqual(shortcutCommands(folded, "slot-1", "any"), []);

  const settings = { ...state, settingsOpen: true };
  assert.deepEqual(shortcutCommands(settings, "slot-3", "any"), [
    { type: "view.set-settings-open", open: false },
    { type: "task.select", taskId: "c" },
  ], "a thread asked for from the settings sheet leaves it");
});

test("a number shortcut counts the rows the sidebar draws, pinned first and a paired computer's among them", () => {
  const remote = workspace({ threads: [thread("remote-pin", { pinnedAt: 2 }), thread("remote", { rankedAt: 5 })] });
  const local = workspace({ threads: [thread("here", { rankedAt: 1 }), thread("pin", { pinnedAt: 1 })] });
  const state: WorkspaceState = { ...local, computers: { ...local.computers, paired: [{ id: "linux", name: "linux", host: "linux.ts.net", status: "connected", error: null, pairedAt: 1, state: remote, capabilities: COMPUTER_CAPABILITIES }] } };
  const reached = (next: WorkspaceState) => [1, 2, 3, 4].flatMap((slot) => shortcutCommands(next, `slot-${slot}`, "any").map((command) => command.type === "task.select" && command.taskId));
  assert.deepEqual(reached(state), ["pin", "remote-pin", "remote", "here"]);
  assert.deepEqual(reached({ ...state, sections: { ...state.sections, pinned: false } }), ["remote", "here"]);
  assert.deepEqual(reached({ ...state, computers: { ...state.computers, picked: ["linux"] } }), ["remote-pin", "remote"]);
  assert.deepEqual(reached({ ...state, computers: { ...state.computers, picked: ["this"] } }), ["pin", "here"]);
});

test("changing a binding persists it, hands it to the window, and stops the capture", () => {
  const capturing = reduce(workspace({ settingsOpen: true }), { type: "view.capture-shortcut", action: "run.allow" });
  assert.equal(capturing.state.capturingShortcut, "run.allow");
  assert.deepEqual(capturing.effects, [{ type: "capture-shortcut", capturing: true }]);

  const bound = reduce(capturing.state, { type: "shortcut.captured", binding: "Mod+Shift+K" });
  assert.equal(bound.state.capturingShortcut, null);
  assert.deepEqual(bound.state.shortcuts, { "run.allow": "Mod+Shift+K" });
  assert.deepEqual(bound.effects.map((effect) => effect.type), ["persist-preferences", "apply-shortcuts", "capture-shortcut"]);
  assert.deepEqual(bound.effects.at(-1), { type: "capture-shortcut", capturing: false });
  assert.equal(deriveView(bound.state).shortcuts.find((setting) => setting.id === "run.allow")!.binding, "Mod+Shift+K");

  const refused = reduce(capturing.state, { type: "shortcut.captured", binding: "Mod+Q" });
  assert.deepEqual(refused.state.shortcuts, {}, "a keystroke the desktop keeps is not taken");
  assert.ok(refused.state.actionError);
  assert.equal(refused.state.capturingShortcut, null);

  const cancelled = reduce(capturing.state, { type: "shortcut.captured", binding: null });
  assert.equal(cancelled.state.capturingShortcut, null);
  assert.deepEqual(cancelled.effects, [{ type: "capture-shortcut", capturing: false }]);

  const reset = reduce(bound.state, { type: "view.reset-shortcuts" });
  assert.deepEqual(reset.state.shortcuts, {});
  assert.deepEqual(reset.effects.map((effect) => effect.type), ["persist-preferences", "apply-shortcuts"]);

  assert.deepEqual(reduce(bound.state, { type: "shortcut.captured", binding: "Mod+J" }).effects, [], "a keystroke nobody asked for is ignored");
});

test("settings that go stop waiting for a keystroke", () => {
  const capturing = reduce(workspace({ settingsOpen: true }), { type: "view.capture-shortcut", action: "run.allow" }).state;

  const closed = reduce(capturing, { type: "view.set-settings-open", open: false });
  assert.equal(closed.state.capturingShortcut, null);
  assert.deepEqual(closed.effects, [{ type: "capture-shortcut", capturing: false }]);

  const blurred = reduce(capturing, { type: "view.set-focused", focused: false });
  assert.equal(blurred.state.capturingShortcut, null);
  assert.deepEqual(blurred.effects, [{ type: "capture-shortcut", capturing: false }]);
});

test("a binding reads the way the platform writes it", () => {
  assert.equal(displayShortcut("Mod+Shift+N", true), "⇧⌘N");
  assert.equal(displayShortcut("Mod+Shift+N", false), "Ctrl+Shift+N");
  assert.equal(displayShortcut("Mod+Alt+ArrowLeft", true), "⌥⌘←");
  assert.equal(displayShortcut("Mod+,", true), "⌘,");
  assert.equal(displayShortcut("nonsense", true), "");
});

test("a desktop binding is written the way the desktop registers it, and is never claimed in the window", () => {
  assert.equal(desktopAccelerator("Alt+Shift+S"), "Alt+Shift+S");
  assert.equal(desktopAccelerator("Mod+Ctrl+ArrowLeft"), "CommandOrControl+Control+Left");
  assert.equal(desktopAccelerator("Mod+Escape"), "CommandOrControl+Esc");
  assert.equal(desktopAccelerator("S"), null, "a keystroke with no modifier would swallow what you type");
  assert.equal(desktopAccelerator("nonsense"), null);

  const bindings = resolveShortcuts({});
  const capture = bindings.find((binding) => binding.action === "window.capture");
  assert.ok(capture);
  assert.equal(capture.surface, "desktop");
  const stroke = parseShortcut(capture.binding);
  assert.equal(shortcutFor(bindings, stroke!, "any"), undefined, "the window never takes the desktop's keystroke");
  assert.equal(shortcutFor(bindings, stroke!, "browser"), undefined);
  assert.equal(shortcutFor(bindings, stroke!, "desktop")!.action, "window.capture");
});
