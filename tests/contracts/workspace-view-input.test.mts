import assert from "node:assert/strict";
import { test } from "vitest";
import { commandLeaves, commandPlacement, isAppCommandType, isExternalCommand, isWorkspaceViewInput, workspaceCommandDefinitions, type WorkspaceViewInput } from "../../src/contracts/workspace-view-input.ts";
import { externalAppCommands } from "../../src/contracts/app-commands.ts";
import { annotationCommands, fileCommands, imageCommands, imageViewCommands, pasteCommands } from "../../src/contracts/attachment-commands.ts";
import { automationCommands } from "../../src/contracts/automation-commands.ts";
import { browserCommands, browserImportCommands } from "../../src/contracts/browser-commands.ts";
import { sessionImportCommands } from "../../src/contracts/session-import-commands.ts";
import { cliCommands } from "../../src/contracts/cli-commands.ts";
import { computerCommands } from "../../src/contracts/computer-commands.ts";
import { computerUseCommands } from "../../src/contracts/computer-use-commands.ts";
import { dictationCommands } from "../../src/contracts/dictation-commands.ts";
import { diffCommands } from "../../src/contracts/diff-commands.ts";
import { engineCommands } from "../../src/contracts/engine-commands.ts";
import { projectCommands } from "../../src/contracts/project-commands.ts";
import { pullRequestCommands } from "../../src/contracts/pull-request-commands.ts";
import { remoteCommands } from "../../src/contracts/remote-commands.ts";
import { reviewCommands, runControlCommands } from "../../src/contracts/run-commands.ts";
import { simulatorCommands } from "../../src/contracts/simulator-commands.ts";
import { homeCommands, sideChatCommands, taskCommands } from "../../src/contracts/task-commands.ts";
import { terminalCommands } from "../../src/contracts/terminal-commands.ts";
import { usageCommands } from "../../src/contracts/usage-commands.ts";
import { viewCommands } from "../../src/contracts/view-commands.ts";
import { worktreeCommands } from "../../src/contracts/worktree-commands.ts";

test("the view can send provider commands, attachments, and presentation reports", () => {
  const inputs: WorkspaceViewInput[] = [
    { type: "engine.reload-settings" },
    { type: "task.send", taskId: "thread", text: "Review the screenshot", attachments: [{ path: "/tmp/screenshot.png", labels: ["button", ""] }], steer: true },
    { type: "attachments.send", attachments: [{ id: "image", source: "data:image/png;base64,AQID", annotations: [{ kind: "box", x: 0, y: 0, width: 0.5, height: 0.5, text: "Fix this" }] }], steer: true },
    { type: "attachments.notice", taskId: "thread", message: null },
    { type: "task.set-policy", policy: "autonomous" },
    { type: "task.set-role", taskId: "thread", role: "reviewer" },
    { type: "task.send", text: "Review this", role: "reviewer" },
    { type: "task.set-role", taskId: "thread", role: null },
    { type: "task.set-effort", engine: "codex", effort: "xhigh" },
    { type: "task.set-effort", engine: "claude", effort: "max" },
    { type: "question.answer", taskId: "thread", runId: "run", requestId: "request", questionId: "question", text: "Use the first choice" },
    { type: "question.set-answer", taskId: "thread", runId: "run", requestId: "request", questionId: "question", text: "" },
    { type: "annotation.add", quote: "text", anchor: { kind: "message", messageId: "message", start: 0, end: 4 } },
    { type: "annotation.recall", annotations: [{ id: "annotation", quote: "text", note: "", anchor: { kind: "diff", comparison: "working", path: "src/app.ts", start: "1", end: "2", side: "new" } }] },
    { type: "annotation.reveal", taskId: "chat", annotationId: "annotation" },
    { type: "view.archive-prompt", threadId: "thread" },
    { type: "view.archive-prompt", threadId: null },
    { type: "view.archive-confirm" },
    { type: "file.attach", files: [{ path: "/repo/src", name: "src", folder: true }] },
    { type: "file.recall", files: [{ id: "file", path: "/repo/file", name: "file" }] },
    { type: "view.reading-point", taskId: "thread", point: { anchor: "message", depth: 0.5 } },
    { type: "view.reading-point", taskId: "thread", point: null },
    { type: "view.set-prompt", prompt: "", taskId: undefined },
    { type: "view.set-menu", menu: null },
    { type: "view.select-dock-index", index: -1 },
    { type: "browser.act", action: { kind: "type", ref: "1", text: "", submit: true } },
    { type: "task.move-worktree", destination: { kind: "worktree", id: "checkout" } },
    { type: "automation.save", draft: { prompt: "Check status", schedule: "0 * * * *", paused: false } },
    { type: "automation.update", patch: { surfaceWhen: "", paused: true } },
    { type: "review.start", target: { type: "commit", sha: "abc", title: null } },
    { type: "diff.set-mode", mode: "branch" },
    { type: "diff.open-commit", taskId: "thread", commit: "60cceb8" },
    { type: "diff.set-range", range: { kind: "commit", commit: "60cceb8" } },
    { type: "image.open", source: "message-image://file/?path=%2Ftmp%2Fshot.png&root=&message=reply" },
    { type: "image.open", source: "message-image://file/?path=%2Ftmp%2Fshot.png&root=&message=reply", gallery: ["message-image://file/?path=%2Ftmp%2Fshot.png&root=&message=reply"] },
    { type: "image.step", delta: -1 },
    { type: "image.close" },
    { type: "image.download" },
    { type: "find.results", target: { kind: "terminal", terminalId: "terminal" }, results: { matches: 0, index: 0, counting: false } },
    { type: "shortcut.captured", binding: null },
    { type: "shortcut.unavailable", refusal: { reason: "unsupported", binding: "Meta+Shift+P", message: "Not available" } },
    { type: "action.failed", message: "Could not read the dropped file" },
  ];
  for (const input of inputs) assert.equal(isWorkspaceViewInput(input), true, input.type);
});

test("a view cannot inject storage, provider, or scheduler events", () => {
  const types = ["store.loaded", "store.thread-loaded", "store.absent", "store.failed", "run.resolved", "run.event", "thread.event", "agent.events", "automation.fired", "remote.changed", "engine.loaded", "worktree.deleted", "preferences.loaded"];
  for (const type of types) assert.equal(isWorkspaceViewInput({ type }), false, type);
  for (const value of [null, [], "task.send", {}, { type: "__proto__" }, { type: "constructor" }, { type: "unknown" }]) {
    assert.equal(isWorkspaceViewInput(value), false);
  }
});

test("malformed fields and nested values are rejected before reaching the reducer", () => {
  const inputs = [
    { type: "diff.set-mode", mode: "pull-request" },
    { type: "task.select" },
    { type: "task.select", taskId: 42 },
    { type: "task.send", text: null },
    { type: "task.send", attachments: [{ path: "/image", labels: [1] }] },
    { type: "attachments.send", attachments: [{ id: "image", source: "data:image/png;base64,AQID", annotations: [{ kind: "circle", x: 0, y: 0, width: 1, height: 1, text: "" }] }] },
    { type: "attachments.send" },
    { type: "task.send", attachments: new Array(2) },
    { type: "question.answer", taskId: "thread", runId: "run", requestId: "request" },
    { type: "question.set-answer", taskId: "thread", runId: "run", requestId: "request", questionId: "question", text: null },
    { type: "task.set-model", engine: "codex", model: "two words" },
    { type: "task.set-effort", engine: "claude", effort: "invented" },
    { type: "task.set-policy", policy: "unrestricted" },
    { type: "task.set-role", taskId: "thread", role: "manager" },
    { type: "task.set-role", taskId: "thread" },
    { type: "annotation.add", quote: "text", anchor: { kind: "message", messageId: "id", start: "0", end: 4 } },
    { type: "annotation.recall", annotations: [{ id: "a", quote: "text" }] },
    { type: "annotation.reveal" },
    { type: "annotation.reveal", annotationId: 7 },
    { type: "view.archive-prompt" },
    { type: "view.archive-prompt", threadId: 7 },
    { type: "file.attach", files: [{ path: "/repo/file", name: "file", folder: false }] },
    { type: "browser.act", action: { kind: "execute", text: "arbitrary script" } },
    { type: "browser.go", delta: 100 },
    { type: "terminal.resize", terminalId: "term", cols: Infinity, rows: 80 },
    { type: "view.reading-point", taskId: "thread", point: { anchor: "message", depth: NaN } },
    { type: "task.move-worktree", destination: { kind: "worktree" } },
    { type: "view.set-capture-options", options: { sound: true } },
    { type: "find.results", target: { kind: "terminal" }, results: { matches: 2 } },
    { type: "find.results", target: { kind: "thread", taskId: null }, results: { matches: "many" } },
    { type: "shortcut.unavailable", refusal: { reason: "taken", binding: "Meta+P" } },
  ];
  for (const input of inputs) assert.equal(isWorkspaceViewInput(input), false, JSON.stringify(input));
});

test("large valid composer content remains within the view contract", () => {
  const text = "x".repeat(2_000_000);
  assert.equal(isWorkspaceViewInput({ type: "paste.add", text }), true);
  assert.equal(isWorkspaceViewInput({ type: "task.send", text, attachments: Array.from({ length: 6 }, (_, index) => ({ path: `/tmp/${index}.png`, labels: [] })) }), true);
});

test("image and commit actions validate their targets at the view boundary", () => {
  assert.equal(isWorkspaceViewInput({ type: "image.open", source: "file:///etc/passwd" }), false);
  assert.equal(isWorkspaceViewInput({ type: "image.open", source: "https://example.com/image.png" }), false);
  assert.equal(isWorkspaceViewInput({ type: "image.open", source: "message-image://file/?path=a", gallery: ["message-image://file/?path=a", "file:///etc/passwd"] }), false);
  assert.equal(isWorkspaceViewInput({ type: "image.step", delta: 2 }), false);
  assert.equal(isWorkspaceViewInput({ type: "diff.open-commit", commit: "--output=/tmp/file" }), false);
  assert.equal(isWorkspaceViewInput({ type: "diff.set-range", range: { kind: "commit", commit: "HEAD;touch x" } }), false);
});

test("every command is declared by exactly one feature", () => {
  const tables = [externalAppCommands, annotationCommands, fileCommands, imageCommands, imageViewCommands, pasteCommands, automationCommands, browserCommands, browserImportCommands, sessionImportCommands, cliCommands, computerCommands, computerUseCommands, dictationCommands, diffCommands, engineCommands, projectCommands, pullRequestCommands, remoteCommands, reviewCommands, runControlCommands, simulatorCommands, homeCommands, sideChatCommands, taskCommands, terminalCommands, usageCommands, viewCommands, worktreeCommands];
  const declared = tables.flatMap((table) => Object.keys(table));
  assert.equal(new Set(declared).size, declared.length);
  assert.deepEqual(new Set(declared), new Set(workspaceCommandDefinitions().map(({ type }) => type)));
});

test("every command declares where it is carried out, and events are not commands", () => {
  const placements = new Set(["local", "thread", "panel", "project", "terminal", "select", "own"]);
  for (const { type } of workspaceCommandDefinitions()) assert.ok(placements.has(commandPlacement(type)), type);
  for (const type of ["action.failed", "find.results", "shortcut.captured", "shortcut.unavailable"]) {
    assert.equal(isAppCommandType(type), false, type);
    assert.equal(workspaceCommandDefinitions().some((definition) => definition.type === type), false, type);
  }
});

test("only the commands that move this window to one of its own threads leave a paired computer", () => {
  const leaving = workspaceCommandDefinitions().map(({ type }) => type).filter(commandLeaves).sort();
  assert.deepEqual(leaving, ["task.new", "task.select", "view.go-back", "view.go-forward", "view.jump-choose", "worktree.open-thread"]);
});

test("what an agent may send is a command the window itself accepts, held to the agent's rule as well", () => {
  const agentCommands = [
    { type: "task.send", text: "Start" },
    { type: "task.archive", taskId: "task-1" },
    { type: "task.dismiss" },
    { type: "task.set-role", taskId: "task-1", role: "reviewer" },
    { type: "run.cancel", taskId: "task-1" },
    { type: "worktree.delete", worktreeId: "wt1" },
    { type: "browser.open", taskId: "task-1", url: "https://example.com" },
    { type: "browser.close-tab", taskId: "task-1", tabId: "tab-1" },
    { type: "browser.select-tab", taskId: "task-1", tabId: "tab-1" },
    { type: "browser.go", taskId: "task-1", delta: 1 },
    { type: "browser.reload", taskId: "task-1" },
    { type: "browser.act", taskId: "task-1", action: { kind: "click", ref: "1" } },
    { type: "simulator.open", taskId: "task-1", device: "iPhone 17" },
    { type: "simulator.input", taskId: "task-1", input: { kind: "tap-element", ref: "1.2" } },
  ];
  for (const command of agentCommands) {
    assert.equal(isExternalCommand(command), true, command.type);
    assert.equal(isWorkspaceViewInput(command), true, command.type);
  }
  const allowed = new Set(agentCommands.map((command) => command.type));
  for (const { type } of workspaceCommandDefinitions()) {
    if (!allowed.has(type)) assert.equal(isExternalCommand({ type, taskId: "task-1" }), false, type);
  }
  assert.equal(isExternalCommand({ type: "task.archive", taskId: 7 }), false, "the window's own field checks still apply");
  assert.equal(isExternalCommand({ type: "browser.go", taskId: "task-1", delta: 3 }), false);
  assert.equal(isWorkspaceViewInput({ type: "browser.go", delta: 1 }), true);
  assert.equal(isExternalCommand({ type: "browser.go", delta: 1 }), false, "an agent names the thread driving the browser");
  assert.equal(isExternalCommand({ type: "task.send", taskId: "task-1", text: "  \n " }), false, "a blank message would be answered as sent with nothing sent");
  assert.equal(isExternalCommand({ type: "simulator.input", taskId: "task-1", udid: "PHONE", input: { kind: "button", button: "home" } }), false, "a run's gestures go to its own dock's device");
  assert.equal(isExternalCommand({ type: "simulator.input", input: { kind: "button", button: "home" } }), false, "an agent names the thread driving the simulator");
  for (const input of [{ kind: "paste", text: "hi" }, { kind: "shortcut", usage: 6 }, { kind: "pasteboard", phase: "leave" }]) {
    assert.equal(isWorkspaceViewInput({ type: "simulator.input", udid: "PHONE", input }), true, input.kind);
    assert.equal(isExternalCommand({ type: "simulator.input", taskId: "task-1", input }), false, `a run never reaches the Mac's clipboard: ${input.kind}`);
  }
});

test("pairing takes only a host, with an optional port, in the form it is dialled in", () => {
  for (const host of ["studio.tail.ts.net", "127.0.0.1:7737", "[::1]:7737"]) assert.equal(isWorkspaceViewInput({ type: "computers.pair", host, name: "Studio", code: "" }), true, host);
  for (const host of ["https://studio.tail.ts.net/", " studio", "studio tail", "studio:99999", ""]) assert.equal(isWorkspaceViewInput({ type: "computers.pair", host, name: "Studio", code: "" }), false, host);
});

test("toast holds, automation edits, and shell restarts are checked at the view boundary", () => {
  const fields = { schedule: "0 8 * * *", prompt: "Check", surfaceWhen: "", endsWhen: "" };
  assert.equal(isWorkspaceViewInput({ type: "view.hold-toasts", held: true }), true);
  assert.equal(isWorkspaceViewInput({ type: "view.hold-toasts", held: "yes" }), false);
  assert.equal(isWorkspaceViewInput({ type: "view.edit-automation", taskId: "t", base: fields, fields }), true);
  assert.equal(isWorkspaceViewInput({ type: "view.edit-automation", taskId: "t", base: fields, fields: { ...fields, prompt: 1 } }), false);
  assert.equal(isWorkspaceViewInput({ type: "terminal.restart", terminalId: "shell" }), true);
  assert.equal(isWorkspaceViewInput({ type: "terminal.restart" }), false);
});

test("resuming or cancelling a usage-limit pause is a view command", () => {
  assert.equal(isWorkspaceViewInput({ type: "limit.resume", taskId: "a" }), true);
  assert.equal(isWorkspaceViewInput({ type: "limit.cancel", taskId: "a" }), true);
});
