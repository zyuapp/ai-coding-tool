import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import { readViewPreferences, VIEW_PREFERENCES_KEY } from "../../src/application/view-preferences.ts";
import { loadViewPreferences } from "../../src/host/view-preferences-store.ts";
import { workspace, preferences, effectAt, run, task } from "./workspace-reducer-fixtures.mts";
import type { ComputerUsePermissions } from "../../src/domain/computer-use.ts";
import type { PlanUsage } from "../../src/domain/plan-usage.ts";
import { AGENT_ENGINES } from "../../src/domain/agent-engine.ts";
import { OPEN_SUBAGENT_GROUPS, type SubagentGroup } from "../../src/domain/run.ts";
import { OPEN_SIDEBAR_SECTIONS, type SidebarSection } from "../../src/domain/sidebar.ts";

test("the panel and sidebar choices are persisted and survive the store loading", () => {
  const restored = run(workspace(), [{ type: "preferences.loaded", preferences: preferences({ sessionPanelOpen: true, sidebarOpen: false }) }]);
  assert.equal(restored.sessionPanelOpen, true);
  assert.equal(restored.sidebarOpen, false);

  const closed = reduce(restored, { type: "view.set-session-panel-open", open: false });
  assert.deepEqual(closed.effects, [{ type: "persist-preferences", preferences: { theme: "aicodingtool-dark", themeMode: "dark", uiFont: "system", monoFont: "system", readingSize: 15, terminalSize: 12, sessionPanelOpen: false, captureSound: true, captureFocus: true, chromeBrowser: false, computerUse: true, memoryProtection: true, idleCompaction: true, browserTools: true, notifications: true, sidebarOpen: false, sections: OPEN_SIDEBAR_SECTIONS, subagentGroups: OPEN_SUBAGENT_GROUPS, favoriteModels: [], shortcuts: {}, browserTabs: {}, browserOrigins: [] } }]);
  assert.equal(closed.state.sessionPanelOpen, false);

  assert.deepEqual(reduce(closed.state, { type: "view.set-session-panel-open", open: false }).effects, [], "an unchanged choice writes nothing");
  assert.deepEqual(reduce(closed.state, { type: "view.set-sidebar-open", open: false }).effects, [], "and so does an unchanged sidebar");
  assert.equal(reduce(closed.state, { type: "view.set-sidebar-open", open: true }).state.sidebarOpen, true);

  const loaded = reduce(restored, { type: "store.loaded", data: { version: 2, tasks: [], projects: [], worktrees: [], lastFolder: null } });
  assert.equal(loaded.state.sessionPanelOpen, true);
  assert.equal(loaded.state.sidebarOpen, false);
});

test("the palette and the ground move on their own axes, and only the ground is remembered as a mode", () => {
  const state = workspace();
  assert.equal(state.theme, "aicodingtool-dark");
  assert.equal(state.themeMode, "dark");

  const palette = reduce(state, { type: "view.set-theme-family", family: "Gruvbox", systemDark: true });
  assert.equal(palette.state.theme, "gruvbox-dark", "a palette keeps the ground it was picked on");
  assert.equal(palette.state.themeMode, "dark");
  assert.deepEqual(reduce(palette.state, { type: "view.set-theme-family", family: "Gruvbox", systemDark: true }).effects, [], "an unchanged palette writes nothing");
  assert.deepEqual(reduce(palette.state, { type: "view.set-theme-family", family: "A Palette We Dropped", systemDark: true }).effects, [], "and a palette the app does not ship is ignored");

  const light = reduce(palette.state, { type: "view.set-theme-mode", mode: "light", systemDark: true });
  assert.equal(light.state.theme, "gruvbox-light", "a ground moves within the palette rather than replacing it");
  assert.equal(light.state.themeMode, "light");
  assert.equal(effectAt(light, "persist-preferences").preferences.themeMode, "light");
});

test("a window set to auto follows the system, and one set to a ground of its own ignores it", () => {
  const auto = reduce(workspace(), { type: "view.set-theme-mode", mode: "auto", systemDark: false });
  assert.equal(auto.state.themeMode, "auto");
  assert.equal(auto.state.theme, "aicodingtool-light");

  const darkened = reduce(auto.state, { type: "view.system-scheme", dark: true });
  assert.equal(darkened.state.theme, "aicodingtool-dark");
  assert.deepEqual(darkened.effects, [], "the system's own choice is not the user's, so it is not written down");
  assert.deepEqual(reduce(darkened.state, { type: "view.system-scheme", dark: true }).effects, []);

  const fixed = reduce(darkened.state, { type: "view.set-theme-mode", mode: "light", systemDark: true });
  assert.equal(fixed.state.theme, "aicodingtool-light");
  assert.equal(reduce(fixed.state, { type: "view.system-scheme", dark: true }).state.theme, "aicodingtool-light", "a ground of its own outranks the system's");
});

test("naming a theme outright names the ground it paints on, so the two axes never disagree", () => {
  const named = reduce(workspace(), { type: "view.set-theme", theme: "tokyo-night-day" });
  assert.equal(named.state.theme, "tokyo-night-day");
  assert.equal(named.state.themeMode, "light");
  assert.deepEqual(reduce(named.state, { type: "view.set-theme", theme: "a-theme-we-dropped" }).effects, []);
});

test("a size is px within the range it is for, and anything outside it is refused", () => {
  const bigger = reduce(workspace(), { type: "view.set-reading-size", size: 19 });
  assert.equal(bigger.state.readingSize, 19);
  assert.equal(effectAt(bigger, "persist-preferences").preferences.readingSize, 19);
  assert.deepEqual(reduce(bigger.state, { type: "view.set-reading-size", size: 19 }).effects, [], "an unchanged size writes nothing");
  assert.deepEqual(reduce(bigger.state, { type: "view.set-reading-size", size: 400 }).effects, []);
  assert.equal(reduce(bigger.state, { type: "view.set-reading-size", size: 400 }).state.readingSize, 19);
  assert.deepEqual(reduce(bigger.state, { type: "view.set-terminal-size", size: 2 }).effects, []);
});

test("the sidebar's folded lists outlive the window", () => {
  const folded = reduce(workspace(), { type: "view.set-section-open", section: "priority", open: false });
  assert.equal(folded.state.sections.priority, false);
  assert.equal(folded.state.sections.running, true, "folding one list leaves the others alone");
  assert.equal(effectAt(folded, "persist-preferences").preferences.sections.priority, false);

  assert.deepEqual(reduce(folded.state, { type: "view.set-section-open", section: "priority", open: false }).effects, [], "an unchanged list writes nothing");
  const unknown = reduce(folded.state, { type: "view.set-section-open", section: "nowhere" as SidebarSection, open: false });
  assert.deepEqual(unknown.state.sections, folded.state.sections);
  assert.deepEqual(unknown.effects, []);
});

test("a folded subagent group is written down, and an unknown group is refused", () => {
  const folded = reduce(workspace(), { type: "view.set-subagent-group", group: "completed", open: false });
  assert.equal(folded.state.subagentGroups.completed, false);
  assert.equal(folded.state.subagentGroups.working, true, "folding one group leaves the others alone");
  assert.equal(effectAt(folded, "persist-preferences").preferences.subagentGroups.completed, false);

  assert.deepEqual(reduce(folded.state, { type: "view.set-subagent-group", group: "completed", open: false }).effects, [], "an unchanged group writes nothing");
  const unknown = reduce(folded.state, { type: "view.set-subagent-group", group: "nowhere" as SubagentGroup, open: false });
  assert.deepEqual(unknown.state.subagentGroups, folded.state.subagentGroups);
  assert.deepEqual(unknown.effects, []);
});

test("model favorites persist, restore, and ignore duplicate commands", () => {
  const pinned = reduce(workspace(), { type: "view.set-model-favorite", engine: "claude", model: "opus", favorite: true });
  assert.deepEqual(pinned.state.favoriteModels, [{ engine: "claude", model: "opus" }]);
  const saved = effectAt(pinned, "persist-preferences").preferences;
  const restored = reduce(workspace(), { type: "preferences.loaded", preferences: saved }).state;
  assert.deepEqual(restored.favoriteModels, [{ engine: "claude", model: "opus" }]);
  assert.deepEqual(reduce(restored, { type: "view.set-model-favorite", engine: "claude", model: "opus", favorite: true }).effects, []);
  const removed = reduce(restored, { type: "view.set-model-favorite", engine: "claude", model: "opus", favorite: false });
  assert.deepEqual(effectAt(removed, "persist-preferences").preferences.favoriteModels, []);
});

test("pinning a model pins it on its own engine, not on another naming the same id", () => {
  const claude = reduce(workspace(), { type: "view.set-model-favorite", engine: "claude", model: "opus", favorite: true }).state;
  const both = reduce(claude, { type: "view.set-model-favorite", engine: "opencode", model: "opus", favorite: true }).state;
  assert.deepEqual(both.favoriteModels, [{ engine: "claude", model: "opus" }, { engine: "opencode", model: "opus" }]);
  const unpinned = reduce(both, { type: "view.set-model-favorite", engine: "claude", model: "opus", favorite: false }).state;
  assert.deepEqual(unpinned.favoriteModels, [{ engine: "opencode", model: "opus" }], "unpinning one leaves the other's pin");
  assert.equal(reduce(claude, { type: "view.set-model-favorite", engine: "galaxy" as never, model: "opus", favorite: true }).state, claude);
});

test("a favorite saved under a replaced model id restores as its successor", () => {
  const storage = new Map<string, string>([[VIEW_PREFERENCES_KEY, JSON.stringify({ favoriteModels: ["gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.2-astra", "gpt-5.6-luna"] })]]);
  assert.deepEqual(readViewPreferences({ getItem: (key) => storage.get(key) ?? null, setItem: () => {} }).favoriteModels, [{ engine: "codex", model: "gpt-6.2-sol" }, { engine: "codex", model: "gpt-6.3-astra" }, { engine: "codex", model: "gpt-6-luna" }]);
});

test("agent settings reload is transient, waits for the worker, and can be retried after failure", () => {
  const initial = workspace();
  const asked = reduce(initial, { type: "engine.reload-settings" });
  assert.deepEqual(asked.effects, [{ type: "engine.reload-settings" }]);
  assert.equal(asked.state.agentSettingsReload, "reloading");
  assert.deepEqual(reduce(asked.state, { type: "engine.reload-settings" }).effects, []);
  const pending = reduce(asked.state, { type: "agent.events", events: [{ type: "engine.settings-reload-status", status: "pending" }] });
  assert.equal(pending.state.agentSettingsReload, "pending");
  assert.deepEqual(reduce(pending.state, { type: "engine.reload-settings" }).effects, []);
  const done = reduce(pending.state, { type: "agent.events", events: [{ type: "engine.settings-reload-status", status: "reloaded" }] });
  assert.equal(done.state.agentSettingsReload, "reloaded");
  assert.equal(done.state.threads, initial.threads);
  assert.deepEqual(done.effects, []);
  const failed = reduce(asked.state, { type: "engine.settings-reload-status", status: "failed", message: "Worker unavailable" });
  assert.equal(failed.state.actionError, "Worker unavailable");
  assert.deepEqual(reduce(failed.state, { type: "engine.reload-settings" }).effects, [{ type: "engine.reload-settings" }]);
});

test("installing the terminal command holds the row while it runs and reports what stopped it", () => {
  const installing = reduce(workspace(), { type: "cli.install" });
  assert.deepEqual(installing.effects, [{ type: "cli.install" }]);
  assert.equal(installing.state.cli.busy, true);

  const installed = reduce(installing.state, { type: "cli.read-status", status: { state: "installed", path: "/usr/local/bin/aic" } });
  assert.deepEqual(installed.state.cli, { status: { state: "installed", path: "/usr/local/bin/aic" }, busy: false, error: null });

  const refused = reduce(reduce(installed.state, { type: "cli.uninstall" }).state, { type: "cli.failed", message: "Cancelled." });
  assert.equal(refused.state.cli.busy, false, "a refusal gives the row its controls back");
  assert.equal(refused.state.cli.error, "Cancelled.");
  assert.deepEqual(refused.state.cli.status, { state: "installed", path: "/usr/local/bin/aic" }, "what the command did not stop being is left alone");

  assert.equal(reduce(refused.state, { type: "cli.install" }).state.cli.error, null, "trying again clears what stopped the last try");
});

test("plan limits keep what each provider said while the next read runs, and drop an overtaken answer", () => {
  const claude: PlanUsage = { status: "available", subscription: "max", windows: [] };
  const reading = reduce(workspace(), { type: "usage.read" });
  assert.deepEqual(reading.effects, AGENT_ENGINES.map((engine) => ({ type: "read-plan-usage", engine, read: 1 })));
  assert.deepEqual(reading.state.planUsage.reading, AGENT_ENGINES);

  const answered = reduce(reading.state, { type: "usage.reported", engine: "claude", read: 1, usage: claude });
  assert.deepEqual(answered.state.planUsage.reading, AGENT_ENGINES.filter((engine) => engine !== "claude"), "a provider that has answered is no longer being read");
  assert.deepEqual(answered.state.planUsage.reports.claude, claude);

  const again = reduce(answered.state, { type: "usage.read" });
  assert.deepEqual(again.state.planUsage.reports.claude, claude, "the page keeps what it shows while the next read runs");

  const late = reduce(again.state, { type: "usage.reported", engine: "claude", read: 1, usage: { status: "not-applicable" } });
  assert.deepEqual(late.state.planUsage.reports.claude, claude, "the answer to the read the refresh replaced says nothing");
});

test("a usage warning put away stays away, once, and between launches", () => {
  const key = "claude:five_hour:near@1787041140000";
  const dismissed = reduce(workspace(), { type: "usage.dismiss-warning", warning: key });
  assert.deepEqual(dismissed.state.planUsage.dismissed, [key]);
  const saved = effectAt(dismissed, "persist-preferences").preferences;
  assert.deepEqual(saved.dismissedUsageWarnings, [key]);
  const again = reduce(dismissed.state, { type: "usage.dismiss-warning", warning: key });
  assert.equal(again.state, dismissed.state);
  const relaunched = reduce(workspace(), { type: "preferences.loaded", preferences: saved });
  assert.deepEqual(relaunched.state.planUsage.dismissed, [key]);
});

test("asking the platform for a permission holds the row until its own dialog answers", () => {
  const granted: ComputerUsePermissions = { accessibility: true, screenRecording: true };

  const polled = reduce(workspace(), { type: "computer-use.read" });
  assert.deepEqual(polled.effects, [{ type: "computer-use.read" }]);

  const asking = reduce(polled.state, { type: "computer-use.enable", permission: "accessibility" });
  assert.equal(asking.state.computerUsePermissions.busy, "accessibility");
  assert.deepEqual(asking.effects, [{ type: "computer-use.enable", permission: "accessibility" }]);

  const meanwhile = reduce(asking.state, { type: "computer-use.permissions", permissions: { accessibility: false, screenRecording: false } });
  assert.equal(meanwhile.state.computerUsePermissions.busy, "accessibility", "a poll during the dialog does not give the row back");

  const answered = reduce(meanwhile.state, { type: "computer-use.permissions", permissions: granted, enabling: true });
  assert.equal(answered.state.computerUsePermissions.busy, null);
  assert.equal(answered.state.computerUsePermissions.restartRequired, true, "a full set the user was sent to grant is worth a restart");
});

test("permissions that were already in place are not taken as a restart the user has to make", () => {
  const found = reduce(workspace(), { type: "computer-use.permissions", permissions: { accessibility: true, screenRecording: true } });

  assert.equal(found.state.computerUsePermissions.restartRequired, false);
});

test("a refusal from the platform gives the row its controls back and says what happened", () => {
  const asking = reduce(workspace(), { type: "computer-use.enable", permission: "screenRecording" });

  const refused = reduce(asking.state, { type: "computer-use.failed", message: "Not permitted.", enabling: true });

  assert.equal(refused.state.computerUsePermissions.busy, null);
  assert.equal(refused.state.computerUsePermissions.error, "Not permitted.");
});

test("a poll that brings the same permissions leaves the window nothing to redraw", () => {
  const permissions: ComputerUsePermissions = { accessibility: true, screenRecording: false };

  const first = reduce(workspace(), { type: "computer-use.permissions", permissions });
  const again = reduce(first.state, { type: "computer-use.permissions", permissions: { ...permissions } });
  assert.equal(again.state, first.state, "the same answer is the same state");

  const changed = reduce(again.state, { type: "computer-use.permissions", permissions: { accessibility: true, screenRecording: true } });
  assert.notEqual(changed.state, first.state);
  assert.deepEqual(changed.state.computerUsePermissions.permissions, { accessibility: true, screenRecording: true });
});

test("picked projects lead a recent list of five that persists and restores", () => {
  let state = workspace();
  for (const projectId of ["a", "b", "c", "d", "e", "f"]) state = reduce(state, { type: "view.remember-project", projectId }).state;
  assert.deepEqual(state.recentProjects, ["f", "e", "d", "c", "b"], "the oldest falls off past five");
  const moved = reduce(state, { type: "view.remember-project", projectId: "c" });
  assert.deepEqual(moved.state.recentProjects, ["c", "f", "e", "d", "b"], "picking one again moves it to the front");
  const saved = effectAt(moved, "persist-preferences").preferences;
  assert.deepEqual(saved.recentProjects, ["c", "f", "e", "d", "b"]);
  assert.deepEqual(reduce(moved.state, { type: "view.remember-project", projectId: "c" }).effects, [], "the project already in front writes nothing");
  const storage = new Map<string, string>([[VIEW_PREFERENCES_KEY, JSON.stringify(saved)]]);
  const read = readViewPreferences({ getItem: (key) => storage.get(key) ?? null, setItem: () => {} });
  assert.deepEqual(reduce(workspace(), { type: "preferences.loaded", preferences: { ...saved, ...read } }).state.recentProjects, ["c", "f", "e", "d", "b"]);
});

test("the projects narrowed to come back after a restart, and so does the one an older build saved alone", () => {
  const read = (stored: object) => loadViewPreferences({ getItem: () => JSON.stringify(stored), setItem: () => {} });
  const picked = reduce(workspace(), { type: "view.set-activity-projects", projectIds: ["web", "api"] });
  const restored = reduce(workspace(), { type: "preferences.loaded", preferences: read(effectAt(picked, "persist-preferences").preferences) });
  assert.deepEqual(restored.state.activityProjects, ["web", "api"]);
  assert.deepEqual(read({ activityProject: "web" }).activityProjects, ["web"]);
});

test("a stored recent list drops what it cannot read and keeps five", () => {
  const storage = new Map<string, string>([[VIEW_PREFERENCES_KEY, JSON.stringify({ recentProjects: ["a", 3, "", "a", "b", "c", "d", "e", "f"] })]]);
  assert.deepEqual(readViewPreferences({ getItem: (key) => storage.get(key) ?? null, setItem: () => {} }).recentProjects, ["a", "b", "c", "d", "e"]);
});

test("a setting changes the thread it names, or with none named the draft and the thread on screen", () => {
  const state = workspace({ threads: [task("a", { engine: "codex", model: "gpt-6.2-sol" }), task("b", { engine: "codex", model: "gpt-6.2-sol" }), task("o", { engine: "opencode" })], currentId: "a" });
  const policy = (next: typeof state, id: string) => next.threads.find((thread) => thread.id === id)?.executionPolicy;

  const unnamed = reduce(state, { type: "task.set-policy", policy: "bypass" }).state;
  assert.deepEqual([policy(unnamed, "a"), policy(unnamed, "b"), unnamed.draftPolicy], ["bypass", "confirm", "bypass"]);

  const named = reduce(state, { type: "task.set-policy", taskId: "b", policy: "autonomous" }).state;
  assert.deepEqual([policy(named, "a"), policy(named, "b"), named.draftPolicy], ["confirm", "autonomous", state.draftPolicy]);

  assert.equal(reduce(state, { type: "task.set-policy", taskId: "o", policy: "autonomous" }).state, state, "a mode the thread's engine lacks is refused");
  assert.equal(reduce(state, { type: "task.set-fast-mode", taskId: "missing", fastMode: true }).state, state, "a thread that is gone takes nothing");
  assert.equal(reduce(state, { type: "task.set-fast-mode", taskId: "b", fastMode: true }).state.threads.find((thread) => thread.id === "b")?.fastMode, true);
});

test("a binding refused as unusable stays up only until the next keystroke is waited for, set, or reset", () => {
  const refused = workspace({ actionError: "That keystroke is taken." });

  assert.equal(reduce(refused, { type: "view.capture-shortcut", action: "thread.jump" }).state.actionError, null);
  assert.equal(reduce(refused, { type: "view.set-shortcut", action: "thread.jump", binding: "Mod+P" }).state.actionError, null);
  assert.equal(reduce(refused, { type: "view.reset-shortcuts" }).state.actionError, null);
});
