import assert from "node:assert/strict";
import { test } from "vitest";
import { z } from "zod";
import { ThreadChannel } from "../../../src/main/agent/thread-channel.mts";
import { threadTools, type ThreadBridge } from "../../../src/main/tools/threads.mts";
import type {
  ExternalCommand,
  ThreadListQuery,
  ThreadRequest,
  ThreadSummary,
} from "../../../src/contracts/threads.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const summary = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: "task-1",
  title: "Rework the sidebar",
  projectId: "project-app",
  projectRoot: "/code/app",
  status: "idle",
  archived: false,
  createdAt: NOW - 5 * HOUR,
  lastActivityAt: NOW - 4 * HOUR,
  messageCount: 12,
  attachmentCount: 0,
  ...overrides,
});

type ThreadCall =
  | ["list", ThreadListQuery]
  | ["read", string, number | undefined]
  | ["wait", string, number]
  | ["command", ExternalCommand];
type FakeThreadBridge = ThreadBridge & { calls: ThreadCall[] };

function fakeBridge(overrides: Partial<ThreadBridge> = {}): FakeThreadBridge {
  const calls: ThreadCall[] = [];
  return {
    calls,
    list: async (query) => { calls.push(["list", query]); return [summary()]; },
    read: async (threadId, limit) => {
      calls.push(["read", threadId, limit]);
      return { thread: summary({ id: threadId }), messages: [{ kind: "user", text: "how do we do it", at: NOW }], omitted: 4 };
    },
    projects: async () => [],
    wait: async (threadId, timeoutMs) => { calls.push(["wait", threadId, timeoutMs]); return { thread: summary({ id: threadId }), timedOut: false, reply: "on branch main" }; },
    command: async (command) => {
      calls.push(["command", command]);
      const taskId = "taskId" in command && typeof command.taskId === "string" ? command.taskId : "task-new";
      return { thread: summary({ id: taskId }) };
    },
    ...overrides,
  };
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof threadTools>[number]["handler"]>>;
type TestTool = { handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };

function toolNamed(bridge: ThreadBridge, name: string): TestTool {
  const definition = threadTools(bridge, () => NOW).find((entry) => entry.name === name);
  assert.ok(definition, `no ${name} tool`);
  return definition as unknown as TestTool;
}

const textOf = (result: ToolResult) => result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");

test("listing threads turns minutes into a query and reports each thread on one line", async () => {
  const bridge = fakeBridge();

  const listed = await toolNamed(bridge, "list_threads").handler({ project: "all", idleMinutes: 180 }, {});
  assert.deepEqual(bridge.calls.at(-1), ["list", { project: "all", idleForMs: 3 * HOUR, limit: 20 }]);
  assert.match(textOf(listed), /Rework the sidebar \[task-1\] · \/code\/app · idle · 12 messages · idle 4h/);

  await toolNamed(bridge, "list_threads").handler({ archived: true, search: "sidebar", limit: 5 }, {});
  assert.deepEqual(bridge.calls.at(-1), ["list", { archived: true, search: "sidebar", limit: 5 }]);

  const empty = await toolNamed(fakeBridge({ list: async () => [] }), "list_threads").handler({}, {});
  assert.match(textOf(empty), /No thread matches/);
});

test("threads with images are asked for by name and say how many messages carry one", async () => {
  const queries: ThreadListQuery[] = [];
  const bridge = fakeBridge({ list: async (query) => { queries.push(query); return [summary({ attachmentCount: 3 })]; } });

  const listed = await toolNamed(bridge, "list_threads").handler({ hasImages: true }, {});
  assert.deepEqual(queries.at(-1), { attachments: true, limit: 20 });
  assert.match(textOf(listed), /12 messages · 3 with images · idle 4h/);

  const plain = await toolNamed(fakeBridge(), "list_threads").handler({}, {});
  assert.doesNotMatch(textOf(plain), /with images/, "a thread without images says nothing about them");
});

test("reading a thread says what it left out rather than dumping the transcript", async () => {
  const bridge = fakeBridge();

  const read = await toolNamed(bridge, "read_thread").handler({ threadId: "task-7", limit: 2 }, {});
  assert.deepEqual(bridge.calls.at(-1), ["read", "task-7", 2]);
  assert.match(textOf(read), /\(4 earlier messages not shown\)/);
  assert.match(textOf(read), /\[user\] how do we do it/);
});

test("thread tools carry computer selectors through the channel and label remote results", async () => {
  const posted: ThreadRequest[] = [];
  const channel = new ThreadChannel((request) => posted.push(request));
  const bridge = channel.bridgeFor("caller");
  const remote = summary({ computer: { id: "linux", name: "Linux", offline: true } });
  const listing = toolNamed(bridge, "list_threads").handler({ computer: "all", limit: 2 }, {});
  assert.deepEqual(posted[0], { type: "thread.request", requestId: posted[0].requestId, taskId: "caller", op: "list", computer: "all", limit: 2 });
  channel.settle({ type: "thread.response", requestId: posted[0].requestId, ok: true, result: [remote] });
  assert.match(textOf(await listing), /computer Linux \[linux\] \(offline, cached\)/);
  const reading = toolNamed(bridge, "read_thread").handler({ threadId: "task-1", computer: "linux", limit: 1 }, {});
  assert.deepEqual(posted[1], { type: "thread.request", requestId: posted[1].requestId, taskId: "caller", op: "read", threadId: "task-1", computer: "linux", limit: 1 });
  channel.settle({ type: "thread.response", requestId: posted[1].requestId, ok: true, result: { thread: remote, messages: [{ kind: "user", text: "Stop the stack", origin: "From Monday · lead", at: 1 }], omitted: 0 } });
  assert.match(textOf(await reading), /computer Linux/);
  assert.match(textOf(await reading), /\[user · From Monday · lead\] Stop the stack/);
});

test("projects are listed by computer, with one that has none and one that is away", async () => {
  const project = { id: "p1", name: "app", root: "/code/app" };
  const bridge = fakeBridge({ projects: async () => [
    { name: "Mac", status: "connected", projects: [project] },
    { id: "box", name: "Box", status: "connected", projects: [] },
    { id: "old", name: "Old", status: "offline", projects: [project] },
    { id: "new", name: "New", status: "offline", projects: null },
  ] });
  const listed = textOf(await toolNamed(bridge, "list_projects").handler({}, {})).split("\n\n");
  assert.equal(listed[0], "Mac (this computer) · online\n- app · /code/app [p1]");
  assert.equal(listed[1], "Box [box] · online · no projects");
  assert.match(listed[2]!, /^Old \[old\] · offline, as last seen\n- app/);
  assert.match(listed[3]!, /^New \[new\] · offline · projects not known yet$/);
});

test("a project is added or cloned on the computer named, and a bad request never leaves the tool", async () => {
  const asked: unknown[] = [];
  const bridge = fakeBridge({ command: async (...args) => { asked.push(args); return { thread: null, project: { id: "p1", name: "tools", root: "/home/me/tools" } }; } });
  const add = (args: Record<string, unknown>) => toolNamed(bridge, "add_project").handler(args, {});
  const added = textOf(await add({ repository: "acme/tools", computer: "Box" }));
  assert.deepEqual(asked.pop(), [{ type: "project.add", root: "~/tools", clone: "https://github.com/acme/tools" }, "Box"]);
  assert.match(added, /project "\/home\/me\/tools" and computer "Box"/);
  await add({ folder: "~/fresh", create: true });
  assert.deepEqual(asked.pop(), [{ type: "project.add", root: "~/fresh", create: true }, undefined]);
  for (const args of [{}, { repository: "https://me:hunter2@github.com/acme/tools" }, { repository: "--upload-pack=x", folder: "~/x" }]) {
    const refused = await add(args);
    assert.equal(refused.isError, true);
    assert.doesNotMatch(textOf(refused), /hunter2/);
  }
  assert.deepEqual(asked, []);
});

test("a start leaves its project out only when asked to in so many words", async () => {
  const asked: unknown[] = [];
  const bridge = fakeBridge({ command: async (...args) => { asked.push(args[2]); return { thread: summary() }; } });
  await toolNamed(bridge, "start_thread").handler({ prompt: "Go", computer: "Box", noProject: true }, {});
  await toolNamed(bridge, "start_thread").handler({ prompt: "Go", computer: "Box" }, {});
  assert.deepEqual(asked, [true, undefined]);
});

test("starting, messaging, archiving and stopping go through the command surface", async () => {
  const bridge = fakeBridge();

  const started = await toolNamed(bridge, "start_thread").handler({ prompt: "Implement item 1", project: "app" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", text: "Implement item 1", project: "app" }]);
  assert.match(textOf(started), /^Started Rework the sidebar \[task-new\]/);

  await toolNamed(bridge, "start_thread").handler({ prompt: "Take the other half", worktree: true, worktreeId: "wt1", model: "sonnet", effort: "max" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", text: "Take the other half", worktreeId: "wt1", model: "sonnet", effort: "max" }], "a checkout that already exists is entered rather than a second one being made");

  await toolNamed(bridge, "message_thread").handler({ threadId: "task-2", text: "also update the README" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", taskId: "task-2", text: "also update the README", steer: true }], "a message joins the run already going rather than queueing behind it");

  await toolNamed(bridge, "archive_thread").handler({ threadId: "task-3" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.archive", taskId: "task-3" }]);

  await toolNamed(bridge, "stop_thread").handler({ threadId: "task-4" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "run.cancel", taskId: "task-4" }]);
});

test("a thread can be started under a name of a few words, by any thread and any coordinator", async () => {
  const bridge = fakeBridge();
  await toolNamed(bridge, "start_thread").handler({ prompt: "Add multiply(a, b) to src/math.js", title: "Add multiply to math.js" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", text: "Add multiply(a, b) to src/math.js", title: "Add multiply to math.js" }]);

  for (const role of [undefined, "coordinator", "member"] as const) {
    const input = z.object(threadTools(bridge, () => NOW, role).find((tool) => tool.name === "start_thread")!.input);
    assert.equal(input.safeParse({ prompt: "Fix it", title: "Fix login" }).success, true, role ?? "any thread");
    assert.equal(input.safeParse({ prompt: "Fix it" }).success, true, "a name is optional");
    assert.equal(input.safeParse({ prompt: "Fix it", title: "  " }).success, false, "a blank name is refused");
    assert.equal(input.safeParse({ prompt: "Fix it", title: "x".repeat(121) }).success, false);
    assert.equal(input.safeParse({ prompt: "  \n " }).success, false, "a blank prompt is refused on its own field");
  }
});

test("an optional start field sent blank is left out, as if never given", async () => {
  const computers: (string | undefined)[] = [];
  const bridge = fakeBridge({ command: async (command, computer) => { bridge.calls.push(["command", command]); computers.push(computer); return { thread: summary() }; } });
  const input = z.object(threadTools(bridge, () => NOW, "coordinator").find((tool) => tool.name === "start_thread")!.input);
  const parsed = input.parse({ prompt: "Fix it", project: " ", worktreeId: "\n", computer: "  ", intent: " ", doneWhen: " it passes ", delivers: "commit" });

  await toolNamed(bridge, "start_thread").handler(parsed, {});

  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", text: "Fix it" }], "a brief with a blank part is not whole");
  assert.deepEqual(computers, [undefined], "a blank computer starts it on this one");
});

test("a blank message is refused rather than answered as sent", () => {
  const input = z.object(threadTools(fakeBridge(), () => NOW).find((tool) => tool.name === "message_thread")!.input);
  assert.equal(input.safeParse({ threadId: "task-2", text: "  \n " }).success, false);
  assert.deepEqual(input.safeParse({ threadId: "task-2", text: " also update the README\n" }).data, { threadId: "task-2", text: "also update the README" });
});

test("deleting a worktree names it by id and reports what became of its loose work", async () => {
  const bridge = fakeBridge({ command: async (command) => { bridge.calls.push(["command", command]); return { thread: null, notice: "Deleted /worktrees/repo-wt1. Recover it with git show refs/aicodingtool/wt1." }; } });
  const deleted = await toolNamed(bridge, "delete_worktree").handler({ worktreeId: "wt1" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "worktree.delete", worktreeId: "wt1" }]);
  assert.equal(textOf(deleted), "Deleted /worktrees/repo-wt1. Recover it with git show refs/aicodingtool/wt1.");
});

test("moving names the thread and the checkout, and passes on a move that waits for this turn", async () => {
  const bridge = fakeBridge();
  const moved = await toolNamed(bridge, "move_to_worktree").handler({ threadId: "task-2", worktreeId: "wt1" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.move-worktree", taskId: "task-2", destination: { kind: "worktree", id: "wt1" } }]);
  assert.match(textOf(moved), /^Moved Rework the sidebar \[task-2\]/);

  await toolNamed(bridge, "move_to_worktree").handler({ threadId: "task-2", worktreeId: null }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.move-worktree", taskId: "task-2", destination: { kind: "local" } }]);

  await toolNamed(bridge, "move_to_worktree").handler({ threadId: "task-2", worktreeId: "new" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.move-worktree", taskId: "task-2", destination: { kind: "new" } }]);

  const own = fakeBridge({ command: async (command) => { own.calls.push(["command", command]); return { thread: summary(), notice: "This thread moves to /worktrees/app-wt1 when this turn ends." }; } });
  const waiting = await toolNamed(own, "move_to_worktree").handler({ worktreeId: "wt1" }, {});
  assert.deepEqual(own.calls.at(-1), ["command", { type: "task.move-worktree", destination: { kind: "worktree", id: "wt1" } }]);
  assert.equal(textOf(waiting), "This thread moves to /worktrees/app-wt1 when this turn ends.");

  await toolNamed(own, "move_to_worktree").handler({ threadId: null, worktreeId: "new", then: "Fix the login bug" }, {});
  assert.deepEqual(own.calls.at(-1), ["command", { type: "task.move-worktree", destination: { kind: "new" }, then: "Fix the login bug" }]);
  await toolNamed(own, "move_to_worktree").handler({ worktreeId: "new", then: null }, {});
  assert.deepEqual(own.calls.at(-1), ["command", { type: "task.move-worktree", destination: { kind: "new" } }]);
});

test("a thread's role is set when it starts, changed later, or taken off", async () => {
  const bridge = fakeBridge();

  await toolNamed(bridge, "start_thread").handler({ prompt: "Review the diff", role: "reviewer" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.send", text: "Review the diff", role: "reviewer" }]);

  const given = await toolNamed(bridge, "set_thread_role").handler({ threadId: "task-2", role: "coordinator" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.set-role", taskId: "task-2", role: "coordinator" }]);
  assert.match(textOf(given), /^Set the role of /);

  const cleared = await toolNamed(bridge, "set_thread_role").handler({ threadId: "task-2", role: null }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.set-role", taskId: "task-2", role: null }]);
  assert.match(textOf(cleared), /^Took the role off /);
});

test("a thread is pinned or unpinned by the one tool, the caller's own when none is named", async () => {
  const bridge = fakeBridge();
  const pinned = await toolNamed(bridge, "pin_thread").handler({ threadId: "task-2", pinned: true }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.set-pinned", taskId: "task-2", pinned: true }]);
  assert.match(textOf(pinned), /^Pinned /);
  const unpinned = await toolNamed(bridge, "pin_thread").handler({ pinned: false }, {});
  assert.deepEqual(bridge.calls.at(-1), ["command", { type: "task.set-pinned", pinned: false }]);
  assert.match(textOf(unpinned), /^Unpinned /);
});

test("waiting reports what the thread said, or that it is still going", async () => {
  const bridge = fakeBridge();

  const finished = await toolNamed(bridge, "wait_for_thread").handler({ threadId: "task-5" }, {});
  assert.deepEqual(bridge.calls.at(-1), ["wait", "task-5", 5 * 60_000], "the default wait is five minutes");
  assert.match(textOf(finished), /^Finished: Rework the sidebar \[task-5\]/);
  assert.match(textOf(finished), /on branch main/);

  await toolNamed(bridge, "wait_for_thread").handler({ threadId: "task-5", timeoutSeconds: 4_000 }, {});
  assert.deepEqual(bridge.calls.at(-1), ["wait", "task-5", 15 * 60_000], "a wait longer than the cap is clamped");

  const patient = fakeBridge({ wait: async () => ({ thread: summary(), timedOut: true, reply: null }) });
  const running = await toolNamed(patient, "wait_for_thread").handler({ threadId: "task-1", timeoutSeconds: 30 }, {});
  assert.match(textOf(running), /^Still working after 30s: /);
});

test("a refused request comes back as a tool error the model can correct", async () => {
  const bridge = fakeBridge({ read: async () => { throw new Error("No thread has the ID ghost."); } });

  const failed = await toolNamed(bridge, "read_thread").handler({ threadId: "ghost" }, {});
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /Thread error: No thread has the ID ghost/);
});

test("the channel scopes each bridge to the thread that is running and times a lost answer out", async () => {
  const posted: ThreadRequest[] = [];
  const channel = new ThreadChannel((request) => posted.push(request), 10, 10);
  const bridge = channel.bridgeFor("task-caller");

  const listing = bridge.list({ project: "current", limit: 3 });
  assert.equal(posted[0].taskId, "task-caller", "the agent never chooses which thread is asking");
  assert.deepEqual(posted[0].op, "list");
  channel.settle({ type: "thread.response", requestId: posted[0].requestId, ok: true, result: [summary()] });
  assert.deepEqual((await listing).map((thread) => thread.id), ["task-1"]);

  const waiting = bridge.wait("task-1", 50);
  assert.equal(posted[1].op, "wait");
  channel.settle({ type: "thread.response", requestId: posted[1].requestId, ok: true, result: { thread: summary(), timedOut: false, reply: "done" } });
  assert.equal((await waiting).reply, "done");

  const refused = bridge.command({ type: "task.archive", taskId: "task-1" });
  channel.settle({ type: "thread.response", requestId: posted[2].requestId, ok: false, message: "No thread has the ID task-1." });
  await assert.rejects(refused, /No thread has the ID task-1/);

  await assert.rejects(bridge.read("task-1"), /did not answer the thread "read" request/);
  assert.equal(channel.settle({ type: "thread.response", requestId: "unknown", ok: true, result: null }), false);
});

test("the thread channel is ready for a synchronous answer and reports a closed port", async () => {
  let immediate!: ThreadChannel;
  immediate = new ThreadChannel((request) => {
    immediate.settle({ type: "thread.response", requestId: request.requestId, ok: true, result: [summary()] });
  });
  assert.deepEqual((await immediate.bridgeFor("task-1").list({})).map((thread) => thread.id), ["task-1"]);

  const closed = new ThreadChannel(() => { throw new Error("port closed"); });
  await assert.rejects(closed.bridgeFor("task-1").read("task-1"), /port closed/);
});
