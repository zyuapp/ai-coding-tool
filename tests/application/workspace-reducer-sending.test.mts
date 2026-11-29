import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce, shortcutCommands, type WorkspaceInput, type WorkspaceTransition } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { parseThreadStore, serializeThreadStore } from "../../src/domain/thread-storage.ts";
import type { AgentModel } from "../../src/domain/agent-engine.ts";
import { EVERY_ENGINE_READY } from "../../src/domain/model-library.ts";
import { isPhoneCommand } from "../../src/contracts/workspace-view-input.ts";
import { task, workspace, activeRun, effectAt, heldWorktree, inside, projected, PROJECT, required, run, running, queueMessage } from "./workspace-reducer-fixtures.mts";

test("a composer send waits for its workspace, then starts the run and clears the draft", () => {
  const drafted = run(workspace(), [{ type: "view.set-prompt", prompt: "Inspect the app" }]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });

  assert.deepEqual(sending.effects, [{ type: "resolve-run-workspace", pendingId: Object.keys(sending.state.pendingRuns)[0], picker: false }]);
  assert.equal(sending.state.threads.length, 0, "no task exists until the workspace resolves");

  const started = reduce(sending.state, { type: "run.resolved", pendingId: sending.effects[0].pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  const [effect] = started.effects;
  assert.equal(effect.type, "start-run");
  assert.equal(effect.command.prompt, "Inspect the app");
  assert.equal(effect.command.title, "Inspect the app");
  assert.equal(effect.command.workspaceId, "projectless");
  assert.equal(started.state.threads[0].messages[0].text, "Inspect the app");
  assert.equal(started.state.activeRuns[effect.command.taskId].runId, effect.command.runId);
  assert.deepEqual(started.state.prompts, {});
  assert.deepEqual(started.state.pendingRuns, {});
});

test("the chosen effort sticks to the task and rides along with its runs", () => {
  const drafted = run(workspace(), [
    { type: "task.set-effort", engine: "claude", effort: "max" },
    { type: "view.set-prompt", prompt: "Inspect the app" },
  ]);
  assert.equal(drafted.draftEffort, "max");

  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(effectAt(started, "start-run").command.effort, "max");
  assert.equal(started.state.threads[0].effort, "max");

  const lowered = reduce(started.state, { type: "task.set-effort", engine: "claude", effort: "low" });
  assert.equal(lowered.state.threads[0].effort, "low");
});

test("a second send is ignored while the first is still resolving", () => {
  const drafted = run(workspace(), [{ type: "view.set-prompt", prompt: "Inspect" }]);
  const first = reduce(drafted, { type: "task.send", attachments: [] });
  const second = reduce(first.state, { type: "task.send", attachments: [] });

  assert.deepEqual(second.effects, []);
  assert.equal(Object.keys(second.state.pendingRuns).length, 1);
});

test("a run whose folder is never reopened reports why and keeps nothing pending", () => {
  const drafted = run(workspace({ projects: [{ id: "project-1", root: "/project" }] }), [
    { type: "task.new", projectId: "project-1" },
    { type: "view.set-prompt", prompt: "Continue" },
  ]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const resolution = effectAt(sending, "resolve-run-workspace");
  assert.deepEqual(sending.effects, [{ type: "resolve-run-workspace", pendingId: resolution.pendingId, picker: true, root: "/project" }]);

  const failed = reduce(sending.state, { type: "run.unresolved", pendingId: resolution.pendingId, message: "Choose the same project folder to continue this task." });
  assert.match(required(failed.state.actionError), /Choose the same project folder/);
  assert.deepEqual(failed.state.pendingRuns, {});
});

test("an action error can be dismissed", () => {
  const failed = workspace({ actionError: "That action is not supported." });
  assert.equal(reduce(failed, { type: "view.dismiss-action-error" }).state.actionError, null);
});

test("a message typed during a run is queued rather than starting a second run", () => {
  const queued = reduce(run(running(), [{ type: "view.set-prompt", prompt: "Also run the tests" }]), { type: "task.send", attachments: [] });

  assert.deepEqual(queued.effects, [], "queueing waits for the run instead of resolving a workspace");
  assert.equal(queued.state.queuedMessages["task-a"].length, 1);
  assert.equal(queued.state.queuedMessages["task-a"][0].text, "Also run the tests");
  assert.deepEqual(queued.state.prompts, {}, "the draft clears so the composer is ready for the next one");
  assert.deepEqual(queued.state.pendingRuns, {});
});

test("steering hands a queued message to the run it was queued against, and delivery threads it", () => {
  const queued = queueMessage(running(), "Check the tests too");
  const [message] = queued.queuedMessages["task-a"];
  const steered = reduce(queued, { type: "task.steer-queued", messageId: message.id });

  assert.deepEqual(steered.effects, [{
    type: "send-run-command",
    command: { type: "steer", taskId: "task-a", runId: "run-a", messageId: message.id, prompt: "Check the tests too" },
  }]);
  assert.equal(steered.state.queuedMessages["task-a"][0].steering, true);
  assert.deepEqual(reduce(steered.state, { type: "task.steer-queued", messageId: message.id }).effects, [], "steering twice sends one command");
  assert.deepEqual(reduce(steered.state, { type: "task.drop-queued", messageId: message.id }).state.queuedMessages["task-a"].length, 1, "a steered message can no longer be dropped");

  const delivered = reduce(steered.state, {
    type: "run.event",
    event: { type: "queued.delivered", taskId: "task-a", runId: "run-a", sequence: 1, messageId: message.id },
  });
  assert.deepEqual(delivered.state.queuedMessages, {});
  assert.equal(required(delivered.state.threads[0]?.messages.at(-1)).text, "Check the tests too");
});

test("rejected steering keeps the message queued, reports the error, and allows retry or removal", () => {
  const queued = queueMessage(queueMessage(running(), "Check the tests too"), "Then update the docs");
  const [message, other] = queued.queuedMessages["task-a"];
  const steering = reduce(queued, { type: "task.steer-queued", messageId: message.id }).state;
  const event = { type: "queued.steer-failed" as const, taskId: "task-a", runId: "run-a", sequence: 1, messageId: message.id, message: "Could not steer. Your message is still queued for the next turn." };
  const failed = reduce(steering, { type: "run.event", event });
  assert.equal(failed.state.actionError, event.message);
  assert.deepEqual(failed.state.queuedMessages["task-a"], [{ ...message, steering: false }, other]);
  assert.deepEqual(failed.state.threads[0].messages, steering.threads[0].messages);
  assert.equal(failed.state.activeRuns["task-a"].status, "running");
  assert.deepEqual(failed.effects, []);

  const retried = reduce(failed.state, { type: "task.steer-queued", messageId: message.id });
  assert.equal(effectAt(retried, "send-run-command").command.type, "steer");
  assert.equal(retried.state.queuedMessages["task-a"][0].steering, true);
  assert.deepEqual(reduce(failed.state, { type: "task.drop-queued", messageId: message.id }).state.queuedMessages["task-a"], [other]);

  const finished = reduce(failed.state, { type: "run.event", event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 2, status: "succeeded" } });
  const resolution = required(finished.effects.find((effect) => effect.type === "resolve-run-workspace"));
  const pending = finished.state.pendingRuns[resolution.pendingId];
  assert.equal(pending.prompt, message.prompt, "leaving the message queued sends it as the next turn");

  assert.deepEqual(reduce(steering, { type: "run.event", event: { ...event, runId: "old-run" } }).state, steering, "a stale run cannot reset steering or display an error");
  assert.equal(reduce(steering, { type: "run.event", event: { ...event, messageId: "missing" } }).state.actionError, null);

  const side = { ...steering, sideChats: [{ id: "task-a", sourceThreadId: "parent", error: null }] };
  const sideFailed = reduce(side, { type: "run.event", event }).state;
  assert.equal(sideFailed.sideChats[0].error, event.message);
  assert.equal(sideFailed.actionError, null, "a side chat reports its error in its own surface");
  assert.equal(sideFailed.queuedMessages["task-a"][0].steering, false);
});

test("command-enter queues the message and steers it in one go", () => {
  const steered = reduce(run(running(), [{ type: "view.set-prompt", prompt: "Stop reading that file" }]), { type: "task.send", attachments: [], steer: true });
  const [message] = steered.state.queuedMessages["task-a"];

  assert.equal(message.steering, true);
  assert.deepEqual(steered.effects, [{
    type: "send-run-command",
    command: { type: "steer", taskId: "task-a", runId: "run-a", messageId: message.id, prompt: "Stop reading that file" },
  }]);
});

test("a finished run drains its queue one message at a time, each getting its own run", () => {
  const queued = queueMessage(queueMessage(running(), "Run the tests"), "Then update the README");

  /** Settles the run the task has going and starts whatever the queue hands on next. */
  const drain = (state: WorkspaceState, runId: string): WorkspaceTransition => {
    const finished = reduce(state, {
      type: "run.event",
      event: { type: "run.status", taskId: "task-a", runId, sequence: 1, status: "succeeded" },
    });
    const [resolve] = finished.effects.filter((effect) => effect.type === "resolve-run-workspace");
    assert.ok(resolve, "the drained queue asks for its workspace the way a send does");
    assert.equal(finished.state.queuedMessages["task-a"].length, 2 - Number(runId !== "run-a"), "a message stays queued until its own run starts");
    return reduce(finished.state, { type: "run.resolved", pendingId: resolve.pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  };

  const first = drain(queued, "run-a");
  const firstStart = effectAt(first, "start-run");
  assert.equal(firstStart.command.prompt, "Run the tests", "the second message is not spoken for by the first");
  assert.equal(required(first.state.threads[0]?.messages.at(-1)).text, "Run the tests");
  assert.deepEqual(first.state.queuedMessages["task-a"].map((message) => message.text), ["Then update the README"], "the rest waits for this run to finish");

  const second = drain(first.state, firstStart.command.runId);
  assert.equal(effectAt(second, "start-run").command.prompt, "Then update the README");
  assert.equal(required(second.state.threads[0]?.messages.at(-1)).text, "Then update the README");
  assert.deepEqual(second.state.queuedMessages, {});
});

test("stopping a run hands the queue back to the composer instead of speaking for the user", () => {
  const queued = queueMessage(running(), "Run the tests");
  const cancelled = reduce(queued, {
    type: "run.event",
    event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 1, status: "cancelled" },
  });

  assert.deepEqual(cancelled.effects, []);
  assert.deepEqual(cancelled.state.queuedMessages, {});
  assert.equal(cancelled.state.prompts["task-a"], "Run the tests");
  assert.ok(cancelled.state.threads[0].runEndedAt, "the work the stop cut short knows when it ended");
});

test("a run that finishes after its thread was archived hands the queue back rather than sending it", () => {
  const archived = reduce(queueMessage(running(), "Then update the docs"), { type: "task.archive", taskId: "task-a" }).state;
  const finished = reduce(archived, { type: "run.event", event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 2, status: "succeeded" } });
  assert.ok(finished.effects.every((effect) => effect.type !== "resolve-run-workspace"), "nothing runs on a thread the user archived");
  assert.deepEqual(finished.state.queuedMessages, {});
  assert.deepEqual(finished.state.pendingRuns, {});
  assert.equal(finished.state.prompts["task-a"], "Then update the docs", "what the user wrote waits in the thread's composer");
  assert.equal(finished.state.actionError, null);
});

test("a message sent while the queue's next run is starting waits behind it, so nothing goes twice or out of order", () => {
  const finished = reduce(queueMessage(running(), "Run the tests"), { type: "run.event", event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 1, status: "succeeded" } });
  const sending = reduce(run(finished.state, [{ type: "view.set-prompt", prompt: "Then the docs" }]), { type: "task.send", attachments: [] });
  assert.deepEqual(sending.state.queuedMessages["task-a"].map((message) => message.text), ["Run the tests", "Then the docs"]);
  assert.equal(Object.keys(sending.state.pendingRuns).length, 1, "only the queue's run is starting");
});

test("a queued message whose run cannot start goes back to the composer rather than waiting on nothing", () => {
  const finished = reduce(queueMessage(queueMessage(running(), "Run the tests"), "Then the docs"), { type: "run.event", event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 1, status: "succeeded" } });
  const { pendingId } = required(finished.effects.find((effect) => effect.type === "resolve-run-workspace"));

  const unresolved = reduce(finished.state, { type: "run.unresolved", pendingId, message: "Choose the project folder again." });
  assert.deepEqual(unresolved.state.queuedMessages, {});
  assert.equal(unresolved.state.prompts["task-a"], "Run the tests\n\nThen the docs");

  const archived = reduce(finished.state, { type: "task.archive", taskId: "task-a" }).state;
  const refused = reduce(archived, { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.deepEqual(refused.state.queuedMessages, {});
  assert.equal(refused.state.prompts["task-a"], "Run the tests\n\nThen the docs", "restoring the thread finds the words in its composer");
});

test("dropping a queued message removes only that one", () => {
  const queued = queueMessage(queueMessage(running(), "First"), "Second");
  const [first] = queued.queuedMessages["task-a"];
  const dropped = reduce(queued, { type: "task.drop-queued", messageId: first.id });

  assert.deepEqual(dropped.effects, []);
  assert.deepEqual(dropped.state.queuedMessages["task-a"].map((message) => message.text), ["Second"]);
  assert.equal(reduce(dropped.state, { type: "task.drop-queued", messageId: first.id }).result?.ok ?? true, true, "a message already gone is simply not there to drop");
  const asked = reduce(dropped.state, { type: "task.drop-queued", messageId: first.id, ifWaiting: true });
  assert.equal(asked.state, dropped.state);
  assert.equal(asked.result?.ok, false, "asked, it says the message had already gone");
});

test("editing a queued message takes it back into the composer, ahead of the draft", () => {
  const queued = run(queueMessage(queueMessage(running(), "First"), "Second"), [
    { type: "paste.add", text: "a log" },
    { type: "view.set-prompt", prompt: "Still typing" },
  ]);
  const [first, second] = queued.queuedMessages["task-a"];
  const edited = reduce(queued, { type: "task.edit-queued", messageId: first.id });

  assert.deepEqual(edited.effects, []);
  assert.deepEqual(edited.state.queuedMessages["task-a"], [second]);
  assert.equal(edited.state.prompts["task-a"], "First\n\nStill typing");
  assert.equal(edited.state.pastes["task-a"].length, 1, "the draft keeps what it already held");
  assert.equal(edited.state.composerFocus, queued.composerFocus + 1);

  const steering = reduce(queued, { type: "task.steer-queued", messageId: first.id }).state;
  assert.equal(reduce(steering, { type: "task.edit-queued", messageId: first.id }).state, steering, "a steered message is already on its way");
  const sent = { ...queued, queuedMessages: { "task-a": [{ ...first, origin: { kind: "coordination" as const } }] } };
  assert.equal(reduce(sent, { type: "task.edit-queued", messageId: first.id }).state, sent, "another thread's message is not the user's to rewrite");

  const starting = reduce(queued, { type: "run.event", event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 1, status: "succeeded" } }).state;
  assert.equal(reduce(starting, { type: "task.edit-queued", messageId: first.id }).state, starting, "a message a starting run is taking is already on its way");
  assert.deepEqual(deriveView(starting).queuedMessages.map((message) => message.starting), [true, undefined]);
});

test("a run starting on a task the user is not looking at leaves them where they are", () => {
  const queued = queueMessage(running(), "Run the tests");
  const looking = run(queued, [{ type: "task.select", taskId: "task-b" }]);
  const finished = reduce({ ...looking, threads: [...looking.threads, task("task-b")] }, {
    type: "run.event",
    event: { type: "run.status", taskId: "task-a", runId: "run-a", sequence: 1, status: "succeeded" },
  });
  const [resolve] = finished.effects.filter((effect) => effect.type === "resolve-run-workspace");
  assert.ok(resolve);
  const started = reduce(finished.state, { type: "run.resolved", pendingId: resolve.pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  assert.equal(started.state.currentId, "task-b", "the drained queue runs without stealing the view");
  assert.equal(required(started.state.activeRuns["task-a"]).runId, resolve.pendingId ? effectAt(started, "start-run").command.runId : undefined);
});

test("a send with no task yet opens the task it creates", () => {
  const sending = reduce(run(workspace(), [{ type: "view.set-prompt", prompt: "Inspect the app" }]), { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  assert.equal(started.state.currentId, started.state.threads[0].id);
});

test("a new thread asks for a name, and the name the user types outlasts the suggestion", () => {
  const drafted = run(workspace(), [{ type: "view.set-prompt", prompt: "Inspect the app" }]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  const taskId = started.state.threads[0].id;

  assert.deepEqual(started.effects.filter((effect) => effect.type === "suggest-title"), [{ type: "suggest-title", taskId, engine: "claude", model: "opus", text: "Inspect the app", attachments: [] }]);
  assert.equal(started.state.threads[0].title, "Inspect the app", "the typed message titles the thread until a suggestion lands");

  const suggested = reduce(started.state, { type: "title.suggested", taskId, title: "App breakage review" });
  const named = suggested.state;
  assert.equal(named.threads[0].title, "App breakage review");
  assert.equal(named.threads[0].updatedAt, started.state.threads[0].updatedAt, "renaming is cosmetic and never reorders recents");
  assert.deepEqual(suggested.effects, [{ type: "send-run-command", command: { type: "label", taskId, title: "App breakage review" } }], "the engine is offered the name it can keep");

  const renaming = reduce(named, { type: "task.rename", taskId, title: "  Nightly audit  " });
  const renamed = renaming.state;
  assert.equal(renamed.threads[0].title, "Nightly audit");
  assert.deepEqual(renaming.effects, [{ type: "send-run-command", command: { type: "label", taskId, title: "Nightly audit" } }]);

  const late = reduce(renamed, { type: "title.suggested", taskId, title: "Something else" });
  assert.equal(late.state.threads[0].title, "Nightly audit");
  assert.deepEqual(late.effects, [], "a suggestion the user has outranked reaches no engine");
  assert.equal(reduce(renamed, { type: "task.rename", taskId, title: "   " }).state, renamed, "an empty name leaves the thread alone");
});

test("only a thread the send just created is named, from what the user typed and any screenshots", () => {
  const existing = task("task-a", { title: "Inspect the app" });
  const drafted = run(workspace({ threads: [existing], currentId: "task-a" }), [{ type: "view.set-prompt", prompt: "Now check the reducer" }]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(started.effects.some((effect) => effect.type === "suggest-title"), false);
  assert.equal(effectAt(started, "start-run").command.title, existing.title);

  const attached = reduce(workspace(), { type: "task.send", attachments: [{ path: "/tmp/shot.png", labels: [] }] });
  const fromImage = reduce(attached.state, { type: "run.resolved", pendingId: effectAt(attached, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(fromImage.state.threads[0].title, "Screenshot");
  assert.deepEqual(
    fromImage.effects.filter((effect) => effect.type === "suggest-title"),
    [{ type: "suggest-title", taskId: fromImage.state.threads[0].id, engine: "claude", model: "opus", text: "", attachments: ["/tmp/shot.png"] }],
    "a screenshot-only thread is named from the screenshot",
  );
});

test("a thread started under a name keeps it, and no title is written for it", () => {
  const sending = reduce(workspace(), { type: "task.send", text: "In this repo, add a multiply(a, b) function and open a pull request.", title: "  Add multiply to math.js  " });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  assert.equal(started.state.threads[0].title, "Add multiply to math.js");
  assert.equal(started.state.threads[0].titleByUser, undefined, "the user can still have it renamed for them later");
  assert.equal(started.effects.some((effect) => effect.type === "suggest-title"), false);
  assert.equal(effectAt(started, "start-run").command.title, "Add multiply to math.js");

  const existing = task("task-a", { title: "Inspect the app" });
  const followUp = reduce(workspace({ threads: [existing] }), { type: "task.send", taskId: "task-a", text: "Now check the reducer", title: "Reducer check" });
  const resumed = reduce(followUp.state, { type: "run.resolved", pendingId: effectAt(followUp, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(resumed.state.threads[0].title, "Inspect the app", "a thread that exists keeps its name");
});

test("choosing another engine's model moves the draft onto that engine, but never a thread that has a message", () => {
  const drafted = reduce(workspace({ draftEngine: "codex", draftModel: "gpt-6.2-sol", draftEffort: "ultra" }), { type: "task.set-model", engine: "claude", model: "sonnet" }).state;
  assert.equal(drafted.draftEngine, "claude");
  assert.equal(drafted.draftModel, "sonnet");
  assert.equal(drafted.draftEffort, "max", "an effort the new model lacks drops to the nearest one below");
  assert.equal(reduce(workspace({ draftEffort: "low" }), { type: "task.set-model", engine: "codex", model: "gpt-6.2-sol" }).state.draftEffort, "low", "an effort both models offer stays");
  assert.equal(deriveView(drafted).engineLocked, false, "a draft may still choose either engine");

  const thread = task("task-a", { model: "opus", messages: [{ id: "m1", kind: "user", text: "Have a look", at: 5 }] });
  const state = workspace({ threads: [thread], currentId: "task-a" });
  assert.equal(deriveView(state).engineLocked, true);
  const held = reduce(state, { type: "task.set-model", engine: "codex", model: "gpt-6.2-sol" }).state;
  assert.equal(held, state, "a thread keeps the engine its first message went to");
  assert.equal(held.threads[0].engine, "claude");
  assert.equal(held.draftEngine, "claude", "nor does the draft move behind the thread's back");
});

test("a send is refused with the command that fixes it when the engine is missing or too old", () => {
  const missing = workspace({
    prompts: { "draft:": "do the thing" },
    engineStatus: { claude: { access: "missing", fix: "curl -fsSL https://claude.ai/install.sh | bash" } },
  });
  const refused = reduce(missing, { type: "task.send", attachments: [] });
  assert.equal(required(refused.state.actionError), "Claude is not installed. Run `curl -fsSL https://claude.ai/install.sh | bash` to fix it.");
  assert.equal(refused.state.actionErrorPage, "engines", "the error carries the settings page that clears it");
  assert.deepEqual(refused.effects, [{ type: "engine.read", refresh: true }], "nothing is started, and the engine is read again in case the user has just fixed it");
  assert.equal(refused.state.prompts["draft:"], "do the thing", "the draft is kept, so the message is not lost");

  const old = workspace({
    prompts: { "draft:": "do the thing" },
    draftEngine: "codex",
    engineStatus: { codex: { access: "outdated", version: "0.147.0", required: "0.150.1", fix: "brew update && brew upgrade --cask codex" } },
  });
  assert.equal(
    required(reduce(old, { type: "task.send", attachments: [] }).state.actionError),
    "Codex 0.147.0 is too old. Update to 0.150.1. Update it in Settings.",
  );
});

test("a send naming its own engine is held to that engine's install, not the draft's", () => {
  const draftMissing = workspace({ draftEngine: "codex", draftModel: "gpt-6.2-sol", engineStatus: { codex: { access: "missing", fix: "brew install --cask codex" } } });
  const onClaude = reduce(draftMissing, { type: "task.send", text: "Inspect the app", engine: "claude", model: "opus" });
  assert.equal(onClaude.state.actionError, null, "a missing Codex does not stop a run on Claude");
  assert.equal(effectAt(onClaude, "resolve-run-workspace").type, "resolve-run-workspace");

  const namedMissing = workspace({ engineStatus: { codex: { access: "missing", fix: "brew install --cask codex" } } });
  const onCodex = reduce(namedMissing, { type: "task.send", text: "Inspect the app", engine: "codex", model: "gpt-6.2-sol" });
  assert.equal(required(onCodex.state.actionError), "Codex is not installed. Run `brew install --cask codex` to fix it.", "a ready Claude draft does not let a run through to a missing Codex");
});

test("only an installed engine the app can upgrade is updated, one at a time", () => {
  const ready = workspace();
  assert.deepEqual(reduce(ready, { type: "engine.update", engine: "codex" }).effects, [], "a ready engine has nothing to update");

  const missing = workspace({ engineStatus: { codex: { access: "missing", fix: "brew install --cask codex" } } });
  assert.deepEqual(reduce(missing, { type: "engine.update", engine: "codex" }).effects, [], "an engine that is not there is installed by the user");

  const managed = workspace({ engineStatus: { claude: { access: "ready", version: "2.1.0", latest: "2.1.300" } } });
  assert.deepEqual(reduce(managed, { type: "engine.update", engine: "claude" }).effects, [], "an install the app cannot upgrade is left to the user");

  const old = workspace({
    engineStatus: {
      claude: { access: "ready", version: "2.1.0", required: "2.1.250", fix: "claude update" },
      codex: { access: "outdated", version: "0.147.0", required: "0.150.1", fix: "brew update && brew upgrade --cask codex" },
    },
  });
  const updating = reduce(old, { type: "engine.update", engine: "codex" });
  assert.deepEqual(updating.effects, [{ type: "engine.update", engine: "codex" }]);
  assert.equal(updating.state.engineUpdating, "codex");
  const waiting = reduce(updating.state, { type: "engine.update", engine: "claude" });
  assert.deepEqual(waiting.effects.filter((effect) => effect.type === "engine.update"), [], "a second update waits for the first");
  assert.deepEqual(waiting.state.engineUpdateQueue, ["claude"]);

  const read = reduce(updating.state, { type: "engine.status", status: { codex: { access: "outdated", version: "0.147.0", required: "0.150.1" } } }).state;
  assert.equal(read.engineUpdating, "codex", "a read that lands while the update runs does not end it");

  const updated = reduce(updating.state, { type: "engine.updated", engine: "codex", status: { codex: { access: "ready", version: "0.150.1" } } }).state;
  assert.equal(updated.engineUpdating, null);
  assert.deepEqual(reduce(updated, { type: "engine.update", engine: "claude" }).effects[0], { type: "engine.update", engine: "claude" }, "an engine that runs but is behind can be updated too");

  const failed = reduce(updating.state, { type: "engine.update-failed", engine: "codex", message: "Run `brew upgrade --cask codex` in your terminal." }).state;
  assert.equal(failed.engineUpdating, null);
  assert.equal(failed.actionError, null, "how an update went is told in its toast");
});

test("an engine's access comes from main, and only a signed-out engine can be signed in to", () => {
  const state = workspace();
  assert.deepEqual(deriveView(state).engineAccess, EVERY_ENGINE_READY, "every engine is ready until main says otherwise");
  assert.deepEqual(reduce(state, { type: "engine.sign-in", engine: "codex" }).effects, [], "a ready engine has nothing to sign in to");

  const signedOut = reduce(state, { type: "engine.status", status: { codex: { access: "signed-out" } } }).state;
  assert.deepEqual(deriveView(signedOut).engineAccess, { ...EVERY_ENGINE_READY, codex: { access: "signed-out" } });
  assert.deepEqual(reduce(signedOut, { type: "engine.sign-in", engine: "codex" }).effects, [{ type: "engine.sign-in", engine: "codex" }]);
  assert.deepEqual(reduce(signedOut, { type: "engine.sign-in", engine: "claude" }).effects, []);

  const missing = reduce(signedOut, { type: "engine.status", status: { codex: { access: "unavailable" } } }).state;
  assert.deepEqual(reduce(missing, { type: "engine.sign-in", engine: "codex" }).effects, [], "an engine that is not there cannot be signed in to");
});

test("engine access is asked of main once while every engine is fine, and again while one is not", () => {
  const state = workspace();
  const asked = reduce(state, { type: "engine.read" });
  assert.deepEqual(asked.effects, [{ type: "engine.read" }]);
  assert.equal(asked.state.engineChecking, true);
  assert.deepEqual(reduce(asked.state, { type: "engine.read" }).effects, [], "a second ask while the first is out asks nothing");
  assert.deepEqual(deriveView(asked.state).engineAccess, EVERY_ENGINE_READY, "every engine is ready until main answers");

  const answered = reduce(asked.state, { type: "engine.status", status: { codex: { access: "signed-out" } } }).state;
  assert.equal(answered.engineChecking, false);
  assert.deepEqual(reduce(answered, { type: "engine.read" }).effects, [], "an engine that only wants signing in to is not asked about again");
  assert.deepEqual(deriveView(answered).engineAccess, { ...EVERY_ENGINE_READY, codex: { access: "signed-out" } });

  const behind = reduce(asked.state, { type: "engine.status", status: { codex: { access: "missing", fix: "brew install --cask codex" } } }).state;
  assert.deepEqual(reduce(behind, { type: "engine.read" }).effects, [{ type: "engine.read", refresh: true }], "an engine the user has to fix is read again on every ask");
  assert.deepEqual(reduce(answered, { type: "engine.read", refresh: true }).effects, [{ type: "engine.read", refresh: true }], "and asking outright always asks");
});

test("an answer that clears the engine clears the error the refused send left behind", () => {
  const missing = workspace({
    prompts: { "draft:": "do the thing" },
    engineStatus: { claude: { access: "missing", fix: "curl -fsSL https://claude.ai/install.sh | bash" } },
  });
  const refused = reduce(missing, { type: "task.send", attachments: [] }).state;

  const stillMissing = reduce(refused, { type: "engine.status", status: { claude: { access: "missing" } } }).state;
  assert.equal(stillMissing.actionError, refused.actionError, "an answer that changes nothing leaves the error where it is");

  const installed = reduce(refused, { type: "engine.status", status: { claude: { access: "ready", version: "2.1.250" } } }).state;
  assert.equal(installed.actionError, null);
  assert.equal(installed.actionErrorPage, null);
});

test("an ask that main could not answer says so and leaves nothing waiting", () => {
  const asked = reduce(workspace(), { type: "engine.read" }).state;
  const failed = reduce(asked, { type: "engine.failed", message: "Engine check failed." }).state;
  assert.equal(failed.engineChecking, false);
  assert.equal(failed.actionError, "Engine check failed.");
  assert.deepEqual(reduce(failed, { type: "engine.read", refresh: true }).effects, [{ type: "engine.read", refresh: true }], "and the next ask is free to go out");
});

test("a model the engine does not offer changes neither the thread nor the draft", () => {
  const state = workspace({ threads: [task("task-a", { model: "opus" })], currentId: "task-a" });
  const foreign = "gpt" as AgentModel;

  assert.equal(reduce(state, { type: "task.set-model", engine: "claude", model: foreign }).state, state);
  assert.equal(reduce(state, { type: "task.set-model", taskId: "task-a", engine: "claude", model: foreign }).state, state);
});

test("an effort the engine does not offer changes neither the thread nor the draft", () => {
  const state = workspace({ threads: [task("task-a", { effort: "high" })], currentId: "task-a" });

  assert.equal(reduce(state, { type: "task.set-effort", engine: "claude", effort: "ultra" }).state, state);
  assert.equal(reduce(state, { type: "task.set-effort", taskId: "task-a", engine: "codex", effort: "ultra" }).state, state, "a Claude thread cannot borrow a Codex effort");

  const draft = workspace();
  assert.equal(draft.draftEngine, "claude");
  assert.equal(reduce(draft, { type: "task.set-effort", engine: "codex", effort: "ultra" }).state, draft, "a Claude draft cannot borrow a Codex effort either");
  assert.equal(reduce(draft, { type: "task.set-effort", engine: "codex", effort: "low" }).state.draftEffort, "low", "an effort both engines offer lands on the draft");

  const codexThread = workspace({ threads: [task("task-c", { engine: "codex", model: "gpt-6.2-sol", effort: "high" })], currentId: "task-c" });
  const raised = reduce(codexThread, { type: "task.set-effort", engine: "codex", effort: "ultra" }).state;
  assert.equal(raised.threads[0].effort, "ultra");
  assert.equal(raised.draftEffort, codexThread.draftEffort, "the Claude draft keeps its own effort");
});

test("a coordinator hands work only to threads, so on any engine it takes no effort that splits work across the engine's own agents", () => {
  const lead = workspace({ threads: [task("lead", { role: "coordinator", engine: "codex", model: "gpt-6.2-sol", effort: "high" })], currentId: "lead" });
  assert.equal(reduce(lead, { type: "task.set-effort", engine: "codex", effort: "ultra" }).state.threads[0].effort, "high");
  assert.equal(reduce(lead, { type: "task.set-effort", engine: "codex", effort: "max" }).state.threads[0].effort, "max");
  assert.deepEqual(shortcutCommands({ ...lead, threads: [{ ...lead.threads[0]!, effort: "max" }] }, "effort.increase", "any"), [], "the keys stop at the deepest effort it takes");

  const draft = workspace({ draftEngine: "codex", draftModel: "gpt-6.2-sol", draftEffort: "high", draftRole: "coordinator" });
  assert.equal(reduce(draft, { type: "task.set-effort", engine: "codex", effort: "ultra" }).state.draftEffort, "high", "a draft that will coordinate takes none either");

  /** One made a coordinator while at Ultra shows and runs at the deepest effort a coordinator takes. */
  const promoted = workspace({ threads: [task("lead", { role: "coordinator", engine: "codex", model: "gpt-6.2-sol", effort: "ultra" })], currentId: "lead" });
  assert.equal(deriveView(promoted).effort, "max");
  assert.equal(deriveView(promoted).coordinating, true);
  const woken = run(promoted, [{ type: "view.set-prompt", prompt: "Plan the release" }]);
  const sending = reduce(woken, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(effectAt(started, "start-run").command.effort, "max");

  const member = workspace({ threads: [task("lead", { role: "coordinator" }), task("member", { parentId: "lead", engine: "codex", model: "gpt-6.2-sol", effort: "high" })], currentId: "member" });
  assert.equal(reduce(member, { type: "task.set-effort", engine: "codex", effort: "ultra" }).state.threads[1].effort, "ultra", "a thread under a coordinator does the work, so it may split it");
});

test("a command that names its task acts on that one, whichever task the user is looking at", () => {
  const state = workspace({
    threads: [task("task-a"), task("task-b")],
    currentId: "task-a",
    activeRuns: { "task-b": activeRun("task-b", "run-b") },
  });

  const modelled = reduce(state, { type: "task.set-model", taskId: "task-b", engine: "claude", model: "haiku" });
  assert.equal(modelled.state.threads[1].model, "haiku");
  assert.equal(modelled.state.threads[0].model, undefined);
  assert.equal(modelled.state.draftModel, workspace().draftModel, "naming a task leaves the composer's draft alone");
  assert.equal(modelled.state.threads[1].engine, "claude", "a thread keeps the engine it started on");

  assert.deepEqual(reduce(state, { type: "run.cancel", taskId: "task-b" }).effects, [
    { type: "send-run-command", command: { type: "cancel", taskId: "task-b", runId: "run-b" } },
  ]);
  assert.deepEqual(reduce(state, { type: "run.cancel" }).effects, [], "task-a has no run of its own");
  assert.deepEqual(reduce(state, { type: "automation.delete", taskId: "task-b" }).effects, [{ type: "automation.delete", taskId: "task-b" }]);
});

test("a command naming a task that does not exist changes nothing", () => {
  const state = workspace({ threads: [task("task-a")], currentId: "task-a" });

  for (const command of [
    { type: "task.set-policy", taskId: "ghost", policy: "autonomous" },
    { type: "task.send", taskId: "ghost", text: "Ship it" },
    { type: "automation.run-now", taskId: "ghost" },
  ] satisfies WorkspaceInput[]) {
    const transition = reduce(state, command);
    assert.equal(transition.state, state, `${command.type} left state alone`);
    assert.deepEqual(transition.effects, []);
  }
});

test("a send that carries its own text starts a thread without touching the draft or the user's place", () => {
  const drafted = run(workspace({ projects: [{ id: "project-1", root: "/project", workspaceId: "workspace-1" }] }), [
    { type: "view.set-prompt", prompt: "Half-typed thought" },
  ]);

  const sending = reduce(drafted, { type: "task.send", project: "project-1", text: "Implement item 1" });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "workspace-1", kind: "project", root: "/project" } });

  const start = effectAt(started, "start-run");
  assert.equal(start.command.prompt, "Implement item 1");
  assert.equal(started.state.threads[0].projectId, "project-1");
  assert.equal(started.state.currentId, null, "an agent's send does not move the user");
  assert.equal(started.state.prompts["draft:"], "Half-typed thought", "the composer keeps what the user was typing");
});

test("a thread can be started in another project by name, and a name that matches nothing is refused", () => {
  const state = workspace({ projects: [
    { id: "project-1", root: "/code/app", workspaceId: "workspace-1" },
    { id: "project-2", root: "/code/site", workspaceId: "workspace-2" },
  ] });

  const sending = reduce(state, { type: "task.send", project: "site", text: "Implement item 1" });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "workspace-2", kind: "project", root: "/code/site" } });
  assert.equal(started.state.threads[0].projectId, "project-2");

  const missing = reduce(state, { type: "task.send", project: "nowhere", text: "Implement item 1" });
  assert.deepEqual(missing.effects, []);
  assert.match(required(missing.state.actionError), /No project matches "nowhere". Open projects: app \(\/code\/app\), site \(\/code\/site\)./);
});

test("several sends can start their own threads at once, unlike the composer's one draft", () => {
  let state = workspace();
  const pendingIds: string[] = [];
  for (const text of ["Implement 1", "Implement 2", "Implement 3"]) {
    const sending = reduce(state, { type: "task.send", text });
    state = sending.state;
    pendingIds.push(effectAt(sending, "resolve-run-workspace").pendingId);
  }
  assert.equal(Object.keys(state.pendingRuns).length, 3);

  for (const pendingId of pendingIds) {
    state = reduce(state, { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } }).state;
  }
  assert.deepEqual(state.threads.map((item) => item.messages[0].text).sort(), ["Implement 1", "Implement 2", "Implement 3"]);
  assert.equal(Object.keys(state.activeRuns).length, 3);
});

test("a send to a running thread queues behind that run rather than the current one", () => {
  const state = workspace({
    threads: [task("task-a"), task("task-b")],
    currentId: "task-a",
    activeRuns: { "task-b": activeRun("task-b", "run-b") },
  });

  const queued = reduce(state, { type: "task.send", taskId: "task-b", text: "Also update the README" });
  assert.deepEqual(queued.effects, []);
  assert.equal(queued.state.queuedMessages["task-b"].length, 1);
  assert.equal(queued.state.queuedMessages["task-a"], undefined);

  const steered = reduce(state, { type: "task.send", taskId: "task-b", text: "Stop and read this", steer: true });
  const effect = effectAt(steered, "send-run-command");
  assert.equal(effect.command.type, "steer");
  assert.equal(effect.command.taskId, "task-b");
});

test("a new thread records when it was created", () => {
  const drafted = run(workspace(), [{ type: "view.set-prompt", prompt: "Inspect the app" }]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  const [created] = started.state.threads;
  assert.ok(created?.createdAt !== undefined && created.createdAt > 0);
  assert.ok(created.createdAt <= required(created.messages[0]).at);
});

test("a draft's @handle becomes a link on the way out, and one naming nothing is left as typed", () => {
  const named = task("t-named", {
    title: "Sink the mode choices",
    lastChangeSnapshot: { files: [], capturedAt: 0 },
    createdAt: 0,
    updatedAt: 0,
  });
  const drafted = run(workspace({ threads: [named] }), [
    { type: "view.set-prompt", prompt: "compare with @sink-the-mode-choices and @nobody" },
  ]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  const sent = "compare with [Sink the mode choices](aicodingtool://thread/t-named) and @nobody";
  assert.equal(effectAt(started, "start-run").command.prompt, sent);
  assert.equal(required(started.state.threads.find((task) => task.id !== "t-named")).messages[0].text, sent);
});

test("a send that carries its own text is not a draft, so its @ is left alone", () => {
  const sending = reduce(workspace(), { type: "task.send", text: "email me at zhuocheng@gmail.com", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });

  assert.equal(effectAt(started, "start-run").command.prompt, "email me at zhuocheng@gmail.com");
});

test("Codex speed is remembered on the thread, inherited by forks, and sent with runs", () => {
  const drafted = run(workspace(), [
    { type: "task.set-model", engine: "codex", model: "gpt-6.2-sol" },
    { type: "task.set-fast-mode", fastMode: true },
    { type: "view.set-prompt", prompt: "Inspect the app" },
  ]);
  assert.equal(deriveView(drafted).fastMode, true);
  const sending = reduce(drafted, { type: "task.send" });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(effectAt(started, "start-run").command.fastMode, true);
  const thread = started.state.threads[0];
  assert.equal(thread.fastMode, true);
  const stored = parseThreadStore(serializeThreadStore({ version: 2, tasks: [thread], projects: [], worktrees: [], lastFolder: null }));
  assert.ok(stored.ok);
  const restored = reduce(workspace(), { type: "store.loaded", data: stored.data }).state;
  assert.equal(deriveView(restored).fastMode, true);
  const forked = reduce(restored, { type: "task.fork" }).state;
  assert.equal(forked.threads.find((item) => item.id !== thread.id)?.fastMode, true);
  const side = reduce(restored, { type: "side-chat.open", chatId: "speed-side" }).state;
  assert.equal(side.threads.find((item) => item.id === "speed-side")?.fastMode, true);
  const off = reduce(restored, { type: "task.set-fast-mode", taskId: thread.id, fastMode: false }).state;
  assert.equal(deriveView(off).fastMode, false);
  assert.equal(off.draftFastMode, true, "a targeted change leaves new-thread defaults alone");
});

test("fast mode stays a Codex preference when switching the draft to Claude", () => {
  const codex = workspace({ draftEngine: "codex", draftModel: "gpt-6.2-sol", draftFastMode: true });
  const claude = reduce(codex, { type: "task.set-model", engine: "claude", model: "opus" }).state;
  assert.equal(deriveView(claude).fastMode, false);
  assert.equal(reduce(claude, { type: "task.set-fast-mode", fastMode: true }).state, claude);
  const back = reduce(claude, { type: "task.set-model", engine: "codex", model: "gpt-6.1-terra" }).state;
  assert.equal(deriveView(back).fastMode, true);
  const thread = workspace({ threads: [task("claude")], currentId: "claude" });
  assert.equal(reduce(thread, { type: "task.set-fast-mode", fastMode: true }).state, thread);
});

test("a role named on a send belongs to the thread it creates, never to one that exists", () => {
  const sending = reduce(workspace(), { type: "task.send", text: "Review the diff", attachments: [], role: "reviewer" });
  assert.equal(sending.state.pendingRuns[effectAt(sending, "resolve-run-workspace").pendingId].role, "reviewer");
  const started = reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(started.state.threads[0].role, "reviewer");

  const taskId = started.state.threads[0].id;
  const again = reduce(started.state, { type: "task.send", taskId, text: "Carry on", attachments: [], role: "coordinator" });
  assert.ok(Object.values(again.state.pendingRuns).every((pending) => pending.role === undefined));
  assert.equal(again.state.threads[0].role, "reviewer");
});

test("a reviewer starts on Auto where its engine has one, else Bypass, and every other role keeps the draft mode", () => {
  const start = (role: "reviewer" | "implementer" | "researcher" | "coordinator", draftPolicy: "confirm" | "plan" | "autonomous" | "bypass", model?: AgentModel) => {
    const sending = reduce(workspace({ draftPolicy }), { type: "task.send", text: "Review the diff", attachments: [], role, ...(model ? { model } : {}) });
    return reduce(sending.state, { type: "run.resolved", pendingId: effectAt(sending, "resolve-run-workspace").pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  };
  for (const draftPolicy of ["confirm", "plan", "autonomous", "bypass"] as const) {
    const started = start("reviewer", draftPolicy);
    assert.equal(started.state.threads[0].executionPolicy, "autonomous", `a Claude reviewer started on ${draftPolicy}`);
    assert.equal(effectAt(started, "start-run").command.policy, "autonomous", "and its first run runs that way too");
  }
  assert.equal(start("reviewer", "confirm", "gpt-6.2-sol").state.threads[0].executionPolicy, "autonomous", "Codex has Auto too");
  assert.equal(start("implementer", "confirm").state.threads[0].executionPolicy, "confirm", "any other role keeps the draft mode");
  assert.equal(start("researcher", "plan").state.threads[0].executionPolicy, "plan");
  assert.equal(start("coordinator", "autonomous").state.threads[0].executionPolicy, "autonomous");
});

test("a draft made a coordinator starts as one, and the next draft starts without a role", () => {
  const drafted = reduce(workspace(), { type: "task.set-role", role: "coordinator" }).state;
  assert.equal(drafted.draftRole, "coordinator");
  const typed = reduce(drafted, { type: "view.set-prompt", prompt: "Split this work up" }).state;
  const sending = reduce(typed, { type: "task.send" });
  const pendingId = effectAt(sending, "resolve-run-workspace").pendingId;
  assert.equal(sending.state.pendingRuns[pendingId].role, "coordinator");
  const started = reduce(sending.state, { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(started.state.threads[0].role, "coordinator");
  assert.equal(started.state.draftRole, null);

  const external = reduce(drafted, { type: "task.send", text: "Look into it", attachments: [] });
  assert.equal(external.state.pendingRuns[effectAt(external, "resolve-run-workspace").pendingId].role, undefined, "a send that is not the composer's own leaves the draft's role alone");
  assert.equal(reduce(drafted, { type: "task.new" }).state.draftRole, null, "a new draft starts without a role");
  assert.equal(reduce(drafted, { type: "task.new", projectId: "project-1" }).state.draftRole, "coordinator", "pointing the draft at another project took its role away");
});

test("another thread's message to an archived thread is refused, here or from a paired computer", () => {
  const archived = workspace({ threads: [task("gone", { archivedAt: 5 }), task("caller")], activeRuns: {} });
  const fromThreads = [{ from: "caller" }, { sender: { threadId: "elsewhere", title: "Lead", computer: "Linux" } }];
  for (const signed of fromThreads) {
    for (const steer of [undefined, true]) {
      const sent = reduce(archived, { type: "task.send", taskId: "gone", text: "Pick this up again", ...signed, ...(steer ? { steer } : {}) });
      assert.equal(sent.result?.ok === false && sent.result.message, "This thread is archived, so only the user can pick it back up, by writing to it or restoring it from Archived threads in Settings.");
      assert.deepEqual(sent.effects, []);
      assert.deepEqual(sent.state.pendingRuns, {});
      assert.equal(sent.state.threads[0].archivedAt, 5);
      assert.equal(sent.state.actionError, archived.actionError, "only the sender hears the refusal");
    }
  }
  const cancelling = reduce({ ...archived, activeRuns: { gone: activeRun("gone", "run-1") } }, { type: "task.send", taskId: "gone", text: "Pick this up again", from: "caller" });
  assert.equal(cancelling.result?.ok, false, "nor is anything queued behind the run archiving it cancels");
  assert.deepEqual(cancelling.state.queuedMessages, {});
});

/** Whether a send brought the archived thread back, as restoring it does, and asked for a checkout to run in. */
function restoredAndSent(sent: WorkspaceTransition, taskId: string) {
  assert.equal(required(sent.state.threads.find((item) => item.id === taskId)).archivedAt, undefined, "the thread is back");
  assert.deepEqual(sent.effects.filter((effect) => effect.type === "send-run-command").map((effect) => effect.type === "send-run-command" && effect.command), [
    { type: "archive", taskId, channel: "main", continuation: { provider: "claude", value: "session" }, archived: false },
  ], "its session is taken back out of the archive, as restoring does");
  assert.ok(sent.effects.some((effect) => effect.type === "resolve-run-workspace"), "and the message goes on to run");
}

test("the user writing to an archived thread still on screen brings it back and sends, from a worktree's list, a coordinator's tab, or the phone", () => {
  const continuation = { provider: "claude", value: "session" } as const;
  const listed = reduce(projected({ ...inside(heldWorktree(), [task("gone", { projectId: PROJECT.id, archivedAt: 5, continuation })]), activeRuns: {} }), { type: "worktree.open-thread", taskId: "gone" }).state;
  assert.equal(listed.currentId, "gone");
  restoredAndSent(reduce(reduce(listed, { type: "view.set-prompt", prompt: "Carry on" }).state, { type: "task.send", attachments: [] }), "gone");

  const led = workspace({ threads: [task("lead", { role: "coordinator" }), task("worker", { parentId: "lead", continuation })], activeRuns: {} });
  const tabbed = reduce(reduce(led, { type: "task.select", taskId: "worker" }).state, { type: "task.archive", taskId: "worker" }).state;
  assert.equal(required(tabbed.threads.find((item) => item.id === "worker")).archivedAt !== undefined, true);
  restoredAndSent(reduce(reduce(tabbed, { type: "view.set-prompt", taskId: "worker", prompt: "Keep going" }).state, { type: "task.send", taskId: "worker", attachments: [] }), "worker");

  const phone = { type: "task.send", taskId: "gone", text: "Carry on" } as const;
  assert.equal(isPhoneCommand(phone), true);
  restoredAndSent(reduce(workspace({ threads: [task("gone", { archivedAt: 5, continuation })], activeRuns: {} }), phone), "gone");
});

test("a message whose thread is archived while its checkout resolves never starts a run", () => {
  const sending = reduce(workspace({ threads: [task("t1")] }), { type: "task.send", taskId: "t1", text: "Run the tests" });
  const pendingId = effectAt(sending, "resolve-run-workspace").pendingId;
  const archived = reduce(sending.state, { type: "task.archive", taskId: "t1" }).state;
  const resolved = reduce(archived, { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  assert.equal(resolved.result?.ok, false);
  assert.ok(resolved.effects.every((effect) => effect.type !== "start-run"));
  assert.deepEqual(resolved.state.activeRuns, {});
  assert.deepEqual(resolved.state.pendingRuns, {});
});

test("the effort keys step another computer's thread from what it runs on, never this window's draft", () => {
  const stepped = (thread: Partial<Thread>, action: "effort.increase" | "effort.decrease") => {
    const remote = workspace({ threads: [task("r1", thread)], currentId: "r1" });
    const base = workspace({ draftModel: "opus", draftEffort: "high" });
    const state: WorkspaceState = { ...base, computers: { ...base.computers, name: "Mac", active: "linux", paired: [{ id: "linux", name: "Linux", host: "linux.ts.net", status: "connected", error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: remote }] } };
    return reduce(state, { type: "view.shortcut", action, surface: "any" } as never).effects.flatMap((effect) => effect.type === "computer.forward" ? effect.inputs : []);
  };
  assert.deepEqual(stepped({ model: "opus", effort: "low" }, "effort.increase"), [{ type: "task.set-effort", engine: "claude", effort: "medium" }]);
  assert.deepEqual(stepped({ model: "opus-next" as never, effort: "high" }, "effort.increase"), [], "a model this build does not know has nothing to step to");
  assert.deepEqual(stepped({ model: "opus", effort: "galaxy" as never }, "effort.decrease"), [], "nor does an effort it does not know");
});

test("a new thread takes only what was sent from the composer, and what was typed while it started stays", () => {
  const sending = run(workspace(), [{ type: "view.set-prompt", prompt: "First thought" }, { type: "task.send", attachments: [] }]);
  const pendingId = Object.keys(sending.pendingRuns)[0];
  const resolved = { type: "run.resolved", pendingId, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } } as const;

  const sent = reduce(sending, resolved).state;
  assert.equal(sent.prompts["draft:"], undefined, "the sent text leaves the composer");

  const extended = reduce(reduce(sending, { type: "view.set-prompt", prompt: "First thought\n\nSecond thought" }).state, resolved).state;
  assert.equal(extended.prompts["draft:"], "Second thought");

  const rewritten = reduce(reduce(sending, { type: "view.set-prompt", prompt: "Something else" }).state, resolved).state;
  assert.equal(rewritten.prompts["draft:"], "Something else");
});
