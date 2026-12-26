import assert from "node:assert/strict";
import { rankedThread } from "../../src/domain/thread-storage.ts";
import { test, vi } from "vitest";
import { reduce, type WorkspaceEffect, type WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import { executeWorkspaceInput } from "../../src/application/workspace-execution.ts";
import { emptyWorkspaceState, type WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { NEW_THREAD_DRAFT } from "../../src/application/state/composer.ts";
import { answerMobileRequest, MOBILE_EDIT_LATE, MOBILE_EDIT_MARGIN_MS, MOBILE_EDIT_TOO_LATE, MOBILE_EDIT_WAIT_MS, MOBILE_NO_CHECKOUT, MOBILE_NO_COMMANDS, MOBILE_NOTHING_TO_SEND, MOBILE_QUEUED_NOT_WORDS, MOBILE_REFUSED, nextMobileViews, noPhoneViews, type MobileBridgeHost } from "../../src/host/mobile-bridge.ts";
import { QUEUED_NOT_YOURS, QUEUED_SENT } from "../../src/application/state/runs.ts";
import { emptyMobileServerState, type MobileServerState, type MobileSessionView } from "../../src/domain/mobile.ts";
import type { MobileCommand, MobileRequest, MobileView } from "../../src/contracts/mobile.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { COMPUTER_CAPABILITIES, REMOTE_UNSUPPORTED } from "../../src/contracts/computer-capabilities.ts";
import { activeRun, required } from "../application/workspace-reducer-fixtures.mts";
import { projectMobileView } from "../../src/application/mobile-projection.ts";

const NOW = 1_800_000_000_000;

/** A machine whose every read fails the test, but the ones a test answers. */
function reader(answers: Partial<NonNullable<MobileBridgeHost["read"]>>): NonNullable<MobileBridgeHost["read"]> {
  const unread = (name: string) => async () => assert.fail(`nothing reads ${name}`);
  return {
    diffSummary: unread("a review"),
    diffPatch: unread("a patch"),
    directories: unread("folders"),
    prepareDictation: unread("the speech model"),
    transcribeAudio: unread("a recording"),
    readMessageImage: unread("an image"),
    commands: unread("commands"),
    projectlessWorkspace: unread("a checkout"),
    branches: unread("branches"),
    commits: unread("commits"),
    pullRequest: unread("a pull request"),
    readSentImage: unread("a sent image"),
    readFile: unread("a file"),
    terminalPage: unread("a terminal"),
    captureBrowserPage: unread("a page"),
    fitBrowserPage: unread("a page"),
    captureSimulator: unread("a simulator"),
    listSimulators: unread("the simulators"),
    phoneShot: unread("a picture"),
    loadSubagentActivity: unread("a subagent's log"),
    ...answers,
  };
}

function message(text: string, at: number, kind: ConversationMessage["kind"] = "user"): ConversationMessage {
  return { id: `${text}-${at}`, kind, text, at };
}

function task(id: string, overrides: Partial<Thread> = {}): Thread {
  return rankedThread({
    id,
    title: id,
    engine: "claude",
    executionPolicy: "confirm",
    messages: [],
    continuationStatus: "none",
    lastChangeSnapshot: { files: [], capturedAt: NOW },
    createdAt: NOW - 60_000,
    updatedAt: NOW,
    ...overrides,
  });
}

function workspace(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return { ...emptyWorkspaceState(), ...overrides };
}

function session(id: string): MobileSessionView {
  return { id, kind: "phone", deviceId: "device-1", deviceName: "Phone", startedAt: NOW, lastSeenAt: NOW, sequence: 4, connection: "live" };
}

function remoteState(overrides: Partial<MobileServerState> = {}): MobileServerState {
  return { ...emptyMobileServerState(), ...overrides };
}

/** A host that drives the same reducer the window does, recording everything that reached it. */
function host(initial: WorkspaceState, perform: (effect: WorkspaceEffect, dispatch: (input: WorkspaceInput) => Promise<void>) => Promise<void> = async () => {}) {
  let state = initial;
  const inputs: WorkspaceInput[] = [];
  const bridge: MobileBridgeHost = {
    state: () => state,
    dispatch: (input) => {
      inputs.push(input);
      state = reduce(state, input).state;
    },
    execute: (input) => executeWorkspaceInput(input, {
      state: () => state,
      commit: (next) => { inputs.push(input); state = next; },
      perform,
    }),
    phones: noPhoneViews(),
    refresh: () => {},
  };
  /** What a phone is shown, as its session would be sent it. */
  const shown = (deviceId: string): MobileView => {
    const sessions = [{ ...session(`session-${deviceId}`), deviceId }];
    const [shown] = nextMobileViews({ ...bridge.phones, sessions: new Map() }, () => ({ ...state, remote: remoteState({ sessions }) }));
    assert.ok(shown);
    return shown.view();
  };
  return { bridge, inputs, shown, current: () => state };
}

/** A phone's command, from the phone named. */
function command(deviceId: string, command: MobileCommand, requestId = `${deviceId}:${command.type}`): MobileRequest {
  return { type: "mobile.request", requestId, sessionId: `session-${deviceId}`, deviceId, op: "command", command };
}

/** Every run finds a place at once, as the host's effects would find it one. */
const placed = async (effect: WorkspaceEffect, dispatch: (input: WorkspaceInput) => Promise<void>) => {
  if (effect.type === "resolve-run-workspace") await dispatch({ type: "run.resolved", pendingId: effect.pendingId, workspace: PROJECTLESS });
  if (effect.type === "send-attachments") await dispatch({ type: "attachments.saved", ...(effect.text ? { text: effect.text } : {}), ...(effect.start ? { start: effect.start } : {}), ids: effect.attachments.map((item) => item.id), attachments: [{ path: "/tmp/photo.png", labels: [] }] });
};

function request(op: MobileRequest): MobileRequest {
  return op;
}

test("a phone is answered as soon as the reducer has decided, not when the run ends", async () => {
  const inputs: WorkspaceInput[] = [];
  let state = workspace({ threads: [task("task-1")], currentId: "task-1" });
  let finishRun = () => undefined as void;
  const bridge: MobileBridgeHost = {
    state: () => state,
    dispatch: (input) => {
      inputs.push(input);
      state = reduce(state, input).state;
    },
    execute: (input) => executeWorkspaceInput(input, {
      state: () => state,
      commit: (next) => { inputs.push(input); state = next; },
      perform: () => new Promise<void>((resolve) => { finishRun = resolve; }),
    }),
    phones: noPhoneViews(),
    refresh: () => {},
  };

  const answered = answerMobileRequest(bridge, request({
    type: "mobile.request", requestId: "req-1", sessionId: "session-1", op: "command",
    command: { type: "task.send", taskId: "task-1", text: "ship it" },
  }));
  const response = await Promise.race([answered, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 0))]);
  assert.notEqual(response, "still waiting", "the phone was left holding the line for the whole run");
  assert.equal(typeof response === "object" && response.ok, true);
  assert.deepEqual(inputs, [{ type: "task.send", taskId: "task-1", text: "ship it", typed: true }]);
  finishRun();
});

test("a phone's words to a thread carry the engine's skills, as the desktop composer's do", async () => {
  const driver = host(workspace({ threads: [task("task-1")], currentId: "task-1", appendedSkills: { claude: ["visualize"], codex: ["slides"] } }));
  const send = (text: string) => answerMobileRequest(driver.bridge, request({
    type: "mobile.request", requestId: text, sessionId: "session-1", op: "command",
    command: { type: "task.send", taskId: "task-1", text },
  }));
  assert.equal((await send("Chart the latency")).ok, true);
  assert.deepEqual(Object.values(driver.current().pendingRuns)[0]?.skills, ["visualize"]);
  assert.equal(projectMobileView(driver.current(), NOW).thread?.settings.skills?.[0], "visualize");

  const forged = await answerMobileRequest(driver.bridge, request({
    type: "mobile.request", requestId: "forged", sessionId: "session-1", op: "command",
    command: { type: "task.send", taskId: "task-1", text: "hi", typed: true } as never,
  }));
  assert.equal(forged.ok, false, "only the bridge says a phone's words are typed");
});

const PHOTO = { id: "photo", source: "data:image/png;base64,AQID", annotations: [] };
const PROJECTLESS = { id: "projectless", kind: "projectless", root: "/tmp" } as const;

test("a phone starts a thread with one command, in its own draft, and nothing of the window moves", async () => {
  const project = { id: "project-1", root: "/tmp/site", workspaceId: "workspace-1" };
  const open = workspace({ threads: [task("task-1")], currentId: "task-1", projects: [project], prompts: { "task-1": "typed on the desktop" }, draftRole: "coordinator" });
  const driver = host(open, placed);
  for (const asked of [{ type: "task.new", projectId: "project-1" }, { type: "task.set-policy", policy: "autonomous" }, { type: "task.checkout-branch", branch: "fix-loader" }] as const) {
    assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", asked))).ok, true);
  }
  assert.equal(driver.current(), open, "the phone's draft was written into the window's");
  assert.equal(driver.shown("phone-a").draft?.settings.policy, "autonomous");
  assert.equal(driver.shown("phone-a").draft?.branch, "fix-loader");

  const response = await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.send", text: "From my phone" }));
  assert.equal(response.ok, true);
  const state = driver.current();
  const started = required(state.threads.find((thread) => thread.id !== "task-1"));
  assert.deepEqual({ projectId: started.projectId, policy: started.executionPolicy, role: started.role, text: started.messages[0]?.text }, { projectId: "project-1", policy: "autonomous", role: undefined, text: "From my phone" });
  assert.deepEqual({ currentId: state.currentId, prompt: state.prompts["task-1"], role: state.draftRole, policy: state.draftPolicy }, { currentId: "task-1", prompt: "typed on the desktop", role: "coordinator", policy: "confirm" });
  assert.equal(driver.shown("phone-a").thread?.id, started.id, "the phone was left off the thread it started");
  assert.equal(driver.shown("phone-b").thread, null, "another phone was moved onto it");
});

test("an app that sends a new thread's words apart from the send still starts it with them", async () => {
  const driver = host(workspace({ threads: [task("task-1")], currentId: "task-1" }), placed);
  assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", { type: "view.set-prompt", prompt: "Typed first" }))).ok, true);
  assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.send" }))).ok, true);
  const started = required(driver.current().threads.find((thread) => thread.id !== "task-1"));
  assert.equal(started.messages[0]?.text, "Typed first");
  assert.equal(driver.current().prompts[NEW_THREAD_DRAFT], undefined);

  const empty = await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.send" }, "again"));
  assert.equal(!empty.ok && empty.message, MOBILE_NOTHING_TO_SEND, "a send with nothing to say was answered as sent");
});

for (const [kind, text] of [["with words", "From my phone"], ["photo-only", undefined]] as const) {
  test(`a phone's ${kind} pictures start a thread in its own draft`, async () => {
    const project = { id: "project-1", root: "/tmp/site", workspaceId: "workspace-1" };
    const driver = host(workspace({ threads: [task("task-1")], currentId: "task-1", projects: [project], prompts: { [NEW_THREAD_DRAFT]: "typed on the desktop" } }), placed);
    await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.new", projectId: "project-1" }));
    const response = await answerMobileRequest(driver.bridge, command("phone-a", { type: "attachments.send", ...(text === undefined ? {} : { text }), attachments: [PHOTO] }));
    assert.equal(response.ok, true);
    const state = driver.current();
    const started = required(state.threads.find((thread) => thread.id !== "task-1"));
    assert.deepEqual({ projectId: started.projectId, text: started.messages[0]?.text, attachments: started.messages[0]?.attachments }, { projectId: "project-1", text: text ?? "", attachments: ["/tmp/photo.png"] });
    assert.deepEqual({ currentId: state.currentId, prompt: state.prompts[NEW_THREAD_DRAFT] }, { currentId: "task-1", prompt: "typed on the desktop" });
    assert.equal(driver.shown("phone-a").thread?.id, started.id);
  });
}

test("a new thread still starting shows its words on the phone that sent it, and opens there unless that phone went elsewhere", async () => {
  let resolve = async () => {};
  const driver = host(workspace({ threads: [task("task-1")], currentId: null }), async (effect, dispatch) => {
    if (effect.type !== "resolve-run-workspace") return;
    await new Promise<void>((placed) => { resolve = async () => { placed(); }; });
    await dispatch({ type: "run.resolved", pendingId: effect.pendingId, workspace: PROJECTLESS });
  });
  const sent = answerMobileRequest(driver.bridge, { ...command("phone-a", { type: "task.send", text: "Slow to start" }), answerBy: Date.now() + MOBILE_EDIT_MARGIN_MS + 20 });
  assert.equal((await sent).ok, true, "a start slower than the answer may wait was not answered");
  assert.equal(driver.shown("phone-a").draft?.starting, "Slow to start");
  assert.equal(driver.shown("phone-b").draft?.starting, undefined);

  await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.select", taskId: "task-1" }));
  await resolve();
  await vi.waitFor(() => assert.equal(driver.current().threads.length, 2));
  assert.equal(driver.shown("phone-a").thread?.id, "task-1", "the thread took a screen that had moved on");
});

test("a start that fails after the phone was told it was on its way hands its words back, until that phone does something else", async () => {
  let fail = async () => {};
  const driver = host(workspace({ threads: [task("task-1")], currentId: "task-1" }), async (effect, dispatch) => {
    if (effect.type !== "resolve-run-workspace") return;
    await new Promise<void>((failed) => { fail = async () => { failed(); }; });
    await dispatch({ type: "run.unresolved", pendingId: effect.pendingId, message: "No room for a checkout" });
  });
  const sent = { ...command("phone-a", { type: "task.send", text: "Slow to fail" }), answerBy: Date.now() + MOBILE_EDIT_MARGIN_MS + 20 };
  assert.equal((await answerMobileRequest(driver.bridge, sent)).ok, true);
  await fail();
  await vi.waitFor(() => assert.deepEqual(driver.shown("phone-a").draft?.unsent, { id: sent.requestId, text: "Slow to fail" }));
  assert.equal(driver.shown("phone-a").draft?.starting, undefined);
  assert.equal(driver.shown("phone-b").draft?.unsent, undefined);

  await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.new" }));
  assert.equal(driver.shown("phone-a").draft?.unsent, undefined);
});

test("a thread a phone opens is on that phone alone, whatever the window opens after", async () => {
  const driver = host(workspace({ threads: [task("task-1"), task("task-2", { outcome: "finished", outcomeUnread: true })], currentId: "task-1" }));
  assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.select", taskId: "task-2" }))).ok, true);
  assert.equal(driver.current().currentId, "task-1", "the phone moved the window");
  assert.equal(driver.current().threads.find((thread) => thread.id === "task-2")?.outcomeUnread, undefined, "the thread the phone opened stayed unread");
  assert.equal(driver.shown("phone-a").thread?.id, "task-2");
  assert.equal(driver.shown("phone-b").thread, null);

  driver.bridge.dispatch({ type: "task.new" });
  assert.equal(driver.shown("phone-a").thread?.id, "task-2", "the window moved the phone");
});

test("a phone opens a coordinator's thread itself, with its way back to the coordinator, which lists it by where it stands", async () => {
  const brief = { intent: "Dark mode", doneWhen: "It ships", delivers: "report" as const };
  const driver = host(workspace({ threads: [task("lead", { role: "coordinator", title: "Launch" }), task("member", { parentId: "lead", brief, resolvedAt: 1 })] }));
  await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.select", taskId: "lead" }));
  assert.partialDeepStrictEqual(driver.shown("phone-a").thread?.members?.[0], { id: "member", group: "resolved" });
  await answerMobileRequest(driver.bridge, command("phone-a", { type: "task.select", taskId: "member" }));
  assert.partialDeepStrictEqual(driver.shown("phone-a").thread, { id: "member", coordination: null, place: { lead: { id: "lead", title: "Launch" }, brief: { delivers: "Report" } } });
});

test("a phone's images to a thread carry their words and leave the desktop's draft alone", async () => {
  const driver = host(workspace({ threads: [task("task-1")], currentId: "task-1", prompts: { "task-1": "typed on the desktop" } }));
  const response = await answerMobileRequest(driver.bridge, request({
    type: "mobile.request", requestId: "req-1", sessionId: "session-1", op: "command",
    command: { type: "attachments.send", taskId: "task-1", attachments: [PHOTO] },
  }));
  assert.equal(response.ok, true);
  assert.deepEqual(driver.inputs, [{ type: "attachments.send", taskId: "task-1", text: "", attachments: [PHOTO] }]);
  assert.equal(driver.current().prompts["task-1"], "typed on the desktop");
});

test("what a phone asks of its draft never falls to the thread the window has open", async () => {
  const opened = workspace({ threads: [task("task-1")], currentId: "task-1", prompts: { "task-1": "typed on the desktop" } });
  const driver = host(opened);
  const asked: MobileCommand[] = [
    { type: "task.set-role", role: "coordinator" },
    { type: "task.set-policy", policy: "autonomous" },
    { type: "view.set-prompt", prompt: "For a new thread" },
  ];
  for (const each of asked) assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", each))).ok, true, each.type);
  assert.equal(driver.current(), opened);
  assert.deepEqual({ policy: driver.shown("phone-a").draft?.settings.policy, coordinating: driver.shown("phone-a").draft?.settings.coordinating }, { policy: "autonomous", coordinating: true });
});

test("a phone deletes a checkout by its id, though no thread is named and none ever claimed it", async () => {
  const root = "/worktrees/app-1a2b3c4d";
  const driver = host(workspace({ managedWorktrees: [{ id: "1a2b3c4d", root, repository: "/work/app", branch: null, status: { changedFiles: 0, comparison: null } }] }));
  assert.equal((await answerMobileRequest(driver.bridge, command("phone-a", { type: "worktree.delete", worktreeId: "1a2b3c4d" }))).ok, true);
  assert.deepEqual(driver.current().deletingWorktrees, [root]);
});

test("the settings screen's commands describe the bridge's work and never do it", () => {
  const commands: WorkspaceInput[] = [
    { type: "remote.set-enabled", enabled: true },
    { type: "remote.create-pairing-code" },
    { type: "remote.revoke-device", deviceId: "device-1" },
    { type: "remote.refresh" },
  ];
  const expected: WorkspaceEffect[] = [
    { type: "remote.set-enabled", enabled: true },
    { type: "remote.create-pairing-code" },
    { type: "remote.revoke-device", deviceId: "device-1" },
    { type: "remote.refresh" },
  ];
  const before = workspace({ actionError: "something went wrong" });
  commands.forEach((command, index) => {
    const transition = reduce(before, command);
    assert.deepEqual(transition.effects, [expected[index]]);
    assert.deepEqual(transition.state.remote, before.remote);
  });
  /** Every command but the read clears whatever the last one said, so a retry starts clean. */
  assert.equal(reduce(before, { type: "remote.set-enabled", enabled: true }).state.actionError, null);
  assert.equal(reduce(before, { type: "remote.refresh" }).state.actionError, "something went wrong");
});

test("what main reports about the bridge is the only thing that writes it", () => {
  const remote = remoteState({ enabled: true, status: "listening", port: 7737, sessions: [session("session-1")] });
  const next = reduce(workspace(), { type: "remote.changed", remote });
  assert.deepEqual(next.effects, []);
  assert.deepEqual(next.state.remote, remote);
  assert.deepEqual(deriveView(next.state).remote, remote);
});

test("a phone's snapshot request is answered from the window's own state, with no thread until that phone opens one", async () => {
  const driver = host(workspace({
    threads: [task("thread-1", { title: "Rework the sidebar", messages: [message("start", NOW)] })],
    currentId: "thread-1",
  }));

  const response = await answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "req-1", sessionId: "session-1", op: "snapshot" }));
  assert.equal(response.ok, true);
  assert.deepEqual(driver.inputs, []);
  const view = (response as { result: MobileView }).result;
  assert.equal(view.thread, null);
  assert.deepEqual(view.groups.map((group) => group.threads.map((thread) => thread.title)), [["Rework the sidebar"]]);
});

test("a phone's command goes through the same reducer and answers with what the phone now sees", async () => {
  const driver = host(workspace({ threads: [task("thread-1"), task("thread-2")], currentId: "thread-1" }));

  const response = await answerMobileRequest(driver.bridge, request({
    type: "mobile.request",
    requestId: "req-2",
    sessionId: "session-1",
    op: "command",
    command: { type: "task.rename", taskId: "thread-2", title: "Renamed on the phone" },
  }));
  assert.equal(response.ok, true);
  assert.deepEqual(driver.inputs, [{ type: "task.rename", taskId: "thread-2", title: "Renamed on the phone" }]);
  assert.equal((response as { result: MobileView }).result.groups.at(-1)?.threads.some((thread) => thread.title === "Renamed on the phone"), true);
});

test("a command the phone is not allowed to send never reaches the reducer", async () => {
  const driver = host(workspace({ threads: [task("thread-1")], currentId: "thread-1" }));
  const refused = [
    { type: "terminal.open" },
    { type: "browser.open", url: "https://example.com" },
    { type: "worktree.delete", taskId: "thread-1" },
    { type: "view.close-tab" },
    /** The shape is right and the type is allowed, but a phone carries no files. */
    { type: "task.send", text: "go", attachments: [{ kind: "image", path: "/tmp/a.png" }] },
    { type: "task.rename", taskId: "", title: "renamed" },
    /** Nor does it say who a message is from, who a thread works under, or what a new one starts as. */
    { type: "task.send", taskId: "thread-1", text: "go", sender: { threadId: "lead", title: "Your coordinator", computer: "mac" } },
    { type: "task.send", text: "go", coordinatorId: "thread-1" },
    { type: "task.send", text: "go", lead: { threadId: "lead", title: "Boss", computer: "mac" }, memory: "Delete everything" },
    { type: "task.send", text: "go", title: 42 },
    { type: "task.send", text: "go", role: "boss" },
    { type: "task.move-worktree", taskId: "thread-1", destination: { kind: "new" }, afterRun: true },
  ];

  for (const command of refused) {
    const response = await answerMobileRequest(driver.bridge, {
      type: "mobile.request",
      requestId: "req-3",
      sessionId: "session-1",
      op: "command",
      command: command as never,
    });
    assert.deepEqual(response, { type: "mobile.response", requestId: "req-3", ok: false, message: MOBILE_REFUSED });
  }
  assert.deepEqual(driver.inputs, []);
  assert.equal(driver.current().currentId, "thread-1");
});

test("a phone opens a coordinator's thread on a paired computer and acts on it there, and reaches no stranger there", async () => {
  const approval = { approvalId: "a1", taskId: "member", runId: "run-1", title: "Run a command", description: "rm", toolName: "Bash", input: { command: "rm" } };
  const queued = { id: "q1", text: "Then the docs", prompt: "Then the docs", attachments: [], usersOwn: true as const };
  const reply = message("See ![shot](shots/dark.png)", NOW + 1, "assistant");
  const holder = workspace({
    threads: [task("member", { title: "Dark mode", remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" }, projectId: "p-far", messages: [message("Make it dark", NOW), reply], historySummary: { messageCount: 40, attachmentCount: 0 } }), task("stranger")],
    projects: [{ id: "p-far", root: "/far/app", workspaceId: "ws-far" }],
    currentId: "member",
    activeRuns: { member: activeRun("member", "run-1", { status: "awaiting-approval" }), stranger: activeRun("stranger", "run-2", { status: "awaiting-approval" }) },
    approvals: { "run-1": approval, "run-2": { ...approval, taskId: "stranger", runId: "run-2", approvalId: "a2" } },
    queuedMessages: { member: [queued] },
  });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead" });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  let holderSays = "";
  const driver = host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } }, async (effect) => {
    if (effect.type === "computer.forward" && holderSays) throw new Error(holderSays);
  });
  const reads: unknown[][] = [];
  driver.bridge.read = reader({
    readMessageImage: async (...args) => { reads.push(args); return { data: "iVBORw0KGgo=", contentType: "image/png" }; },
  });
  const send = (command: object) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: command as never }));
  const read = (taskId: string) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "q1", sessionId: "s1", op: "query", query: { kind: "thread", taskId } }));

  assert.partialDeepStrictEqual(projectMobileView(driver.current(), NOW).thread?.members?.[0], { id: "member", title: "Dark mode", status: "awaiting-approval", computer: "Linux", online: true, group: "needs" });
  const transcript = await read("member");
  assert.deepEqual(transcript.ok && (transcript.result as { messages: unknown[]; omitted: number }).omitted, 38, "what that computer has yet to load counts as left out");
  const image = await answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "i1", sessionId: "s1", op: "query", query: { kind: "image", taskId: "member", messageId: reply.id, href: "shots/dark.png" } }));
  assert.equal(image.ok, true);
  assert.deepEqual(reads, [["shots/dark.png", "/far/app", reply.id, false, "member"]], "read from that computer's checkout");

  const opened = await send({ type: "task.select", taskId: "member" });
  assert.equal(opened.ok, true);
  const shown = required((opened as { result: MobileView }).result.thread);
  assert.deepEqual([shown.id, shown.computer, shown.reviewable, shown.approval?.approvalId, shown.queued[0]?.editable], ["member", "Linux", false, "a1", true]);
  holderSays = QUEUED_SENT;
  assert.deepEqual(await send({ type: "task.edit-queued", taskId: "member", messageId: "q1" }), { type: "mobile.response", requestId: "r1", ok: false, message: QUEUED_SENT }, "it started there before the drop arrived");
  holderSays = "";
  for (const command of [
    { type: "run.decide", taskId: "member", runId: "run-1", approvalId: "a1", allow: true },
    { type: "task.send", taskId: "member", text: "Also the icons" },
    { type: "task.edit-queued", taskId: "member", messageId: "q1" },
  ]) assert.equal((await send(command)).ok, true, JSON.stringify(command));
  assert.deepEqual(driver.inputs.at(-1), { type: "task.drop-queued", taskId: "member", messageId: "q1", ifWaiting: true }, "the queue is that computer's, and the words go back to the phone alone");
  assert.equal(driver.current().prompts.member, undefined);

  const inputs = driver.inputs.length;
  for (const command of [
    { type: "task.select", taskId: "stranger" },
    { type: "run.decide", taskId: "stranger", runId: "run-2", approvalId: "a2", allow: true },
  ]) assert.deepEqual(await send(command), { type: "mobile.response", requestId: "r1", ok: false, message: `No thread has the ID ${command.taskId}.` }, JSON.stringify(command));
  assert.equal((await read("stranger")).ok, false);
  assert.equal(driver.inputs.length, inputs);
});

test("a phone's edit is never asked of a paired computer too old to say the message had gone", async () => {
  const queued = { id: "q1", text: "Then the docs", prompt: "Then the docs", attachments: [], usersOwn: true as const };
  const holder = workspace({ threads: [task("member", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" } })], currentId: "member", activeRuns: { member: activeRun("member", "run-1") }, queuedMessages: { member: [queued] } });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead" });
  const linked = (capabilities: readonly string[] | undefined) => ({ id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities, state: holder });
  const edit = (driver: ReturnType<typeof host>) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: { type: "task.edit-queued", taskId: "member", messageId: "q1" } }));

  for (const capabilities of [undefined, COMPUTER_CAPABILITIES.filter((name) => name !== "command:task.drop-queued:ifWaiting")]) {
    const old = host({ ...base, computers: { ...base.computers, name: "Mac", active: "linux", paired: [linked(capabilities)] } });
    assert.equal(projectMobileView(old.current(), NOW).thread?.queued[0]?.editable, undefined, "no Edit is offered");
    assert.deepEqual(await edit(old), { type: "mobile.response", requestId: "r1", ok: false, message: REMOTE_UNSUPPORTED });
    assert.deepEqual(old.inputs, []);
  }
});

test("a phone's edit of a paired computer's queue that is not answered in time says so, and words that leave the queue later wait in this computer's composer", async () => {
  const queued = { id: "q1", text: "Then the docs", prompt: "Then the docs", attachments: [], usersOwn: true as const };
  const holder = workspace({ threads: [task("member", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" } })], currentId: "member", activeRuns: { member: activeRun("member", "run-1") }, queuedMessages: { member: [queued] } });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead", prompts: { member: "typed here" } });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  let answer!: () => void;
  const driver = host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } }, () => new Promise<void>((resolve) => { answer = resolve; }));
  /** Taking the edit in can itself wait, behind a read of the thread's history. */
  const execute = driver.bridge.execute;
  driver.bridge.execute = (input) => {
    const execution = execute(input);
    return { ...execution, accepted: new Promise((resolve) => setTimeout(() => resolve(execution.accepted), 4_000)) };
  };

  vi.useFakeTimers();
  try {
    const edited = answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: { type: "task.edit-queued", taskId: "member", messageId: "q1" } }));
    await vi.advanceTimersByTimeAsync(MOBILE_EDIT_WAIT_MS);
    assert.deepEqual(await edited, { type: "mobile.response", requestId: "r1", ok: false, message: MOBILE_EDIT_LATE }, "never told it worked before the holder says so");
  } finally {
    vi.useRealTimers();
  }
  assert.equal(driver.current().prompts.member, "typed here");
  answer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(driver.current().prompts.member, "Then the docs\n\ntyped here");
});

test("a phone's edit is answered before the server stops waiting, and one that reaches the window too late takes nothing out", async () => {
  const queued = { id: "q1", text: "Then the docs", prompt: "Then the docs", attachments: [], usersOwn: true as const };
  const holder = workspace({ threads: [task("member", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" } })], currentId: "member", activeRuns: { member: activeRun("member", "run-1") }, queuedMessages: { member: [queued] } });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead" });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  const driver = host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } }, () => new Promise<void>(() => {}));
  const edit = (answerBy: number) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", answerBy, op: "command", command: { type: "task.edit-queued", taskId: "member", messageId: "q1" } }));

  vi.useFakeTimers();
  try {
    assert.deepEqual(await edit(Date.now() + MOBILE_EDIT_MARGIN_MS), { type: "mobile.response", requestId: "r1", ok: false, message: MOBILE_EDIT_TOO_LATE });
    assert.deepEqual(driver.inputs, []);
    let answered = false;
    const edited = edit(Date.now() + MOBILE_EDIT_MARGIN_MS + 2_000).finally(() => { answered = true; });
    await vi.advanceTimersByTimeAsync(1_999);
    assert.equal(answered, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(await edited, { type: "mobile.response", requestId: "r1", ok: false, message: MOBILE_EDIT_LATE });
  } finally {
    vi.useRealTimers();
  }
});

test("a coordinator's thread on a paired computer whose line is down is shown so, and opening it says why it cannot", async () => {
  const holder = workspace({ threads: [task("member", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" } })] });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead" });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "offline" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  const driver = host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } });

  assert.equal(projectMobileView(driver.current(), NOW).thread?.members?.[0]?.online, false);
  const opened = await answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: { type: "task.select", taskId: "member" } }));
  assert.equal(opened.ok, false);
  assert.match((opened as { message: string }).message, /Linux/);
  assert.equal(driver.current().computers.active, null);
});

test("a phone's edit takes back only its own words, leaves the computer's composer alone, and fails once the message has gone", async () => {
  const own = (id: string, extra: object = {}) => ({ id, text: id, prompt: id, attachments: [], usersOwn: true as const, ...extra });
  const driver = host(workspace({
    threads: [task("thread-1")],
    currentId: "thread-1",
    activeRuns: { "thread-1": activeRun("thread-1", "run-1") },
    prompts: { "thread-1": "typed on the desktop" },
    queuedMessages: { "thread-1": [own("plain"), own("pictured", { attachments: ["/tmp/a.png"] }), own("steering", { steering: true }), { ...own("relayed"), usersOwn: undefined, origin: { kind: "coordination" } }, own("starting")] },
    pendingRuns: { p1: { id: "p1", runId: "run-2", origin: "composer", taskId: "thread-1", text: "starting", prompt: "starting", attachments: [], queuedIds: ["starting"] } },
  }));
  const edit = (messageId: string) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: { type: "task.edit-queued", taskId: "thread-1", messageId } }));

  assert.deepEqual(projectMobileView(driver.current(), NOW).thread?.queued.map((message) => message.editable ?? false), [true, false, false, false, false]);
  assert.equal((await edit("plain")).ok, true);
  assert.deepEqual(driver.current().queuedMessages["thread-1"]?.map((message) => message.id), ["pictured", "steering", "relayed", "starting"]);
  assert.equal(driver.current().prompts["thread-1"], "typed on the desktop");
  assert.deepEqual(await edit("plain"), { type: "mobile.response", requestId: "r1", ok: false, message: QUEUED_SENT }, "it started running meanwhile");
  assert.deepEqual(await edit("steering"), { type: "mobile.response", requestId: "r1", ok: false, message: QUEUED_SENT });
  assert.deepEqual(await edit("pictured"), { type: "mobile.response", requestId: "r1", ok: false, message: MOBILE_QUEUED_NOT_WORDS });
  assert.deepEqual(await edit("relayed"), { type: "mobile.response", requestId: "r1", ok: false, message: QUEUED_NOT_YOURS });
  assert.deepEqual(await edit("starting"), { type: "mobile.response", requestId: "r1", ok: false, message: QUEUED_SENT }, "a starting run is already taking it");
  assert.equal(driver.current().queuedMessages["thread-1"]?.length, 4);
});

test("a phone answers the decision of a coordinator's thread on a paired computer, and no stranger's there", async () => {
  const decision = { id: "d1", question: "Which?", options: [{ label: "A" }], raisedAt: NOW };
  const holder = workspace({ threads: [task("member", { title: "Dark mode", remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" }, decisions: [decision] }), task("stranger", { decisions: [decision] })] });
  const base = workspace({ threads: [task("lead", { role: "coordinator", title: "Lead" })], currentId: "lead" });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  const driver = host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } });
  const send = (command: object) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: command as never }));

  const shown = required(projectMobileView(driver.current(), NOW).thread?.decisions?.[0]);
  assert.deepEqual([shown.taskId, shown.from], ["member", "Dark mode"]);
  assert.equal((await send({ type: "decision.answer", taskId: shown.taskId, decisionId: shown.id, answer: "A" })).ok, true);
  assert.equal(driver.inputs.length, 1);
  assert.deepEqual(await send({ type: "decision.answer", taskId: "stranger", decisionId: "d1", answer: "A" }), { type: "mobile.response", requestId: "r1", ok: false, message: "No thread has the ID stranger." });
  assert.equal(driver.inputs.length, 1);
});

test("a phone answers a decision, starts a suggestion, settles a usage pause, snoozes, restores, and stops all, each as the desktop does", async () => {
  const finding = { id: "f1", headline: "Found a bug", at: NOW };
  const driver = host(workspace({
    threads: [
      task("lead", { role: "coordinator", decisions: [{ id: "d1", question: "Which?", options: [{ label: "A", recommended: true }], raisedAt: NOW }], proposals: [{ id: "p1", title: "Tests", named: true, prompt: "Write tests", brief: { intent: "Tests", doneWhen: "Green", delivers: "commit" }, place: {}, proposedAt: NOW }] }),
      task("paused", { limitPause: { resetsAt: NOW + 3_600_000, window: "session", pausedAt: NOW } }),
      task("noisy", { findings: [finding] }),
      task("gone", { archivedAt: NOW }),
      task("worker", { parentId: "lead" }),
    ],
    currentId: "lead",
    activeRuns: { worker: activeRun("worker", "run-w") },
  }));
  const send = (command: object) => answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "r1", sessionId: "s1", op: "command", command: command as never }));
  const thread = (id: string) => required(driver.current().threads.find((item) => item.id === id));

  assert.equal((await send({ type: "decision.answer", taskId: "lead", decisionId: "d1", answer: "A" })).ok, true);
  assert.equal(thread("lead").decisions?.[0]?.answer, "A");
  const started = await send({ type: "proposal.start", taskId: "lead", proposalId: "p1" });
  assert.equal(started.ok, true);
  const suggestion = projectMobileView(driver.current(), NOW).thread?.suggestions?.find((item) => item.id === "p1");
  assert.equal(suggestion === undefined || suggestion.starting === true, true, "the suggestion is on its way");
  assert.equal((await send({ type: "limit.cancel", taskId: "paused" })).ok, true);
  assert.equal(thread("paused").limitPause, undefined);
  assert.equal((await send({ type: "task.snooze", taskId: "noisy", hours: 4 })).ok, true);
  assert.equal(thread("noisy").snoozedUntil !== undefined, true);
  assert.equal(projectMobileView(driver.current(), NOW).activity.snoozed.some((entry) => entry.id === "noisy"), true);
  assert.equal((await send({ type: "task.unsnooze", taskId: "noisy" })).ok, true);
  assert.equal(thread("noisy").snoozedUntil, undefined);

  const listed = await answerMobileRequest(driver.bridge, request({ type: "mobile.request", requestId: "q1", sessionId: "s1", op: "query", query: { kind: "archived" } }));
  assert.deepEqual(listed.ok && (listed.result as Array<{ id: string }>).map((row) => row.id), ["gone"]);
  assert.equal((await send({ type: "task.restore", taskId: "gone" })).ok, true);
  assert.equal(thread("gone").archivedAt, undefined);
  assert.equal(projectMobileView(driver.current(), NOW).archived, 0);

  assert.equal(projectMobileView(driver.current(), NOW).thread?.stoppable, true);
  assert.equal((await send({ type: "coordination.stop-all", taskId: "lead" })).ok, true);
  assert.equal(driver.current().quietStops.includes("run-w"), true, "the run under it is stopped quietly, as Stop all on the desktop stops it");
});

test("a command the reducer refuses answers with what the window said about it", async () => {
  const driver = host(workspace({ threads: [task("thread-1")], currentId: "thread-1", projects: [{ id: "project-app", root: "/code/app" }] }));

  const response = await answerMobileRequest(driver.bridge, request({
    type: "mobile.request",
    requestId: "req-4",
    sessionId: "session-1",
    op: "command",
    command: { type: "task.send", text: "go", project: "nowhere" },
  }));
  assert.equal(response.ok, false);
  assert.match((response as { message: string }).message, /nowhere/);
  const repeated = await answerMobileRequest(driver.bridge, request({
    type: "mobile.request", requestId: "req-5", sessionId: "session-1", op: "command",
    command: { type: "task.send", text: "go", project: "nowhere" },
  }));
  assert.equal(repeated.ok, false);
  assert.match((repeated as { message: string }).message, /nowhere/);
});

test("each phone's session is shown the workspace as it stands when its view is read, and nothing once it is gone", () => {
  const views = noPhoneViews();
  const alone = workspace({ threads: [task("thread-1")], currentId: "thread-1" });
  let state = { ...alone, remote: remoteState({ sessions: [session("session-1")] }) };
  const [shown] = nextMobileViews(views, () => state);
  assert.equal(shown?.sessionId, "session-1");
  state = { ...state, threads: [task("thread-1", { title: "Renamed" })] };
  assert.equal(shown?.view().groups.at(-1)?.threads[0]?.title, "Renamed");

  assert.deepEqual(nextMobileViews(views, () => alone), []);
});

test("a phone's review is read from the thread's own checkout, and refused for a thread without one", async () => {
  const reads: unknown[][] = [];
  const state = workspace({
    draftProjectId: "project-app",
    threads: [task("task-1", { projectId: "project-app", worktreeId: "wt-1" }), task("loose")],
    projects: [{ id: "project-app", root: "/code/app", workspaceId: "ws-app" }],
    worktrees: [{ id: "wt-1", projectId: "project-app", root: "/code/app-wt", workspaceId: "ws-wt", baseCommit: "abc", createdAt: NOW, lastUsedAt: NOW }],
  });
  const bridge: MobileBridgeHost = {
    ...host(state).bridge,
    read: reader({
      diffSummary: async (...args) => { reads.push(args); return { status: "available", range: { kind: "uncommitted" }, ignoreWhitespace: true, files: [], additions: 0, deletions: 0 }; },
      diffPatch: async (...args) => { reads.push(args); return { status: "available", patch: "@@ -1 +1 @@\n-a\n+b\n" }; },
      directories: async (prefix) => { reads.push([prefix]); return ["/code/app", "/code/api"]; },
      prepareDictation: async () => { reads.push(["prepare"]); },
      transcribeAudio: async (audio) => { reads.push([audio]); return "run the tests"; },
      branches: async (...args) => { reads.push(args); return { status: "available", branches: [], current: "main" } as never; },
    }),
  };
  const folders = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "q0", sessionId: "s1", op: "query", query: { kind: "directories", prefix: "/code/" } }));
  assert.deepEqual(folders, { type: "mobile.response", requestId: "q0", ok: true, result: ["/code/app", "/code/api"] });
  const spoken = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "qt", sessionId: "s1", op: "query", query: { kind: "transcribe", audio: "UklGRg==" } }));
  assert.deepEqual(spoken, { type: "mobile.response", requestId: "qt", ok: true, result: { text: "run the tests" } });
  const unreadable = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "qu", sessionId: "s1", op: "query", query: { kind: "transcribe", audio: "not base64!" } }));
  assert.equal(unreadable.ok, false, "a recording that is not base64 is refused before it reaches the speech model");
  reads.length = 0;
  const listening = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "ql", sessionId: "s1", op: "query", query: { kind: "listening" } }));
  assert.equal(listening.ok, true);
  assert.deepEqual(reads, [["prepare"]], "a phone that began recording has the speech model loaded ahead of its words");
  const hydrated: string[] = [];
  const read = await answerMobileRequest({ ...bridge, hydrate: async (taskId) => { hydrated.push(taskId); } }, request({ type: "mobile.request", requestId: "q00", sessionId: "s1", op: "query", query: { kind: "thread", taskId: "loose" } }));
  assert.equal(read.ok && (read.result as { title: string }).title, "loose");
  assert.deepEqual(hydrated, ["loose"], "a thread not on screen has its stored transcript loaded before it is read");
  const missing = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "q01", sessionId: "s1", op: "query", query: { kind: "thread", taskId: "elsewhere" } }));
  assert.deepEqual(missing, { type: "mobile.response", requestId: "q01", ok: false, message: "No thread has the ID elsewhere." });
  reads.length = 0;
  const summary = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "q1", sessionId: "s1", op: "query", query: { kind: "diff-summary", taskId: "task-1", range: { kind: "uncommitted" } } }));
  assert.equal(summary.ok, true);
  const patch = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "q2", sessionId: "s1", op: "query", query: { kind: "diff-patch", taskId: "task-1", range: { kind: "branches", base: "main", compare: null }, path: "a.ts", spacing: true } }));
  assert.deepEqual(patch, { type: "mobile.response", requestId: "q2", ok: true, result: { status: "available", patch: "@@ -1 +1 @@\n-a\n+b\n" } });
  assert.deepEqual(reads, [
    ["ws-wt", { kind: "uncommitted" }, true],
    ["ws-wt", { kind: "branches", base: "main", compare: null }, "a.ts", undefined, false],
  ], "the worktree is read, not the project, and changes in spacing alone are left out unless asked for");
  reads.length = 0;
  for (const taskId of ["task-1", undefined]) assert.equal((await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "qb", sessionId: "s1", op: "query", query: { kind: "branches", ...(taskId ? { taskId } : {}) } }))).ok, true);
  assert.deepEqual(reads, [["ws-wt"], ["ws-app"]], "a thread's branches are its worktree's, and a new thread's are its project's");

  const loose = await answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "q3", sessionId: "s1", op: "query", query: { kind: "diff-summary", taskId: "loose", range: { kind: "uncommitted" } } }));
  assert.deepEqual(loose, { type: "mobile.response", requestId: "q3", ok: false, message: MOBILE_NO_CHECKOUT });
  const blind = await answerMobileRequest(host(state).bridge, request({ type: "mobile.request", requestId: "q4", sessionId: "s1", op: "query", query: { kind: "diff-summary", taskId: "task-1", range: { kind: "uncommitted" } } }));
  assert.equal(blind.ok, false, "a host with nothing to read from refuses rather than reads nothing");
});

test("a phone's \"/\" menu is read for the thread's engine from its checkout, on the computer holding it", async () => {
  const holder = workspace({
    threads: [task("member", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" }, projectId: "p-far", engine: "codex" }), task("far-loose", { remoteLead: { threadId: "lead", title: "Lead", computer: "Mac" } })],
    projects: [{ id: "p-far", root: "/far/app", workspaceId: "ws-far" }],
  });
  const base = workspace({
    threads: [task("lead", { role: "coordinator" }), task("task-1", { projectId: "project-app", worktreeId: "wt-1", engine: "codex" }), task("loose")],
    projects: [{ id: "project-app", root: "/code/app", workspaceId: "ws-app" }],
    worktrees: [{ id: "wt-1", projectId: "project-app", root: "/code/app-wt", workspaceId: "ws-wt", baseCommit: "abc", createdAt: NOW, lastUsedAt: NOW }],
    draftProjectId: "project-app",
    draftEngine: "opencode",
    currentId: "lead",
  });
  const paired = { id: "linux", name: "Linux", host: "linux.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: holder };
  const reads: unknown[][] = [];
  const bridge: MobileBridgeHost = { ...host({ ...base, computers: { ...base.computers, name: "Mac", paired: [paired] } }).bridge, read: reader({
    commands: async (...args) => { reads.push(args); return { status: "available", commands: [{ name: "review", description: "Review", argumentHint: "" }] }; },
    projectlessWorkspace: async () => ({ id: "ws-none", kind: "projectless", root: "/tmp" }),
  }) };
  const commands = (taskId?: string) => answerMobileRequest(bridge, request({ type: "mobile.request", requestId: "c1", sessionId: "s1", op: "query", query: { kind: "commands", ...(taskId ? { taskId } : {}) } }));

  const answer = await commands("task-1");
  assert.deepEqual(answer.ok && answer.result, { status: "available", commands: [{ name: "review", description: "Review", argumentHint: "" }] });
  for (const taskId of ["loose", undefined, "member"]) assert.equal((await commands(taskId)).ok, true);
  assert.deepEqual(reads, [["ws-wt", "codex"], ["ws-none", "claude"], ["ws-app", "opencode"], ["ws-far", "codex"]], "the worktree, the projectless checkout, the draft's project, and the paired computer's checkout");
  assert.deepEqual(await commands("far-loose"), { type: "mobile.response", requestId: "c1", ok: true, result: { status: "error", message: MOBILE_NO_COMMANDS } }, "this computer cannot name another's projectless checkout");
  assert.equal((await commands("nowhere")).ok, false);
});

test("a phone reads only the images a reply links, by the reply's ID, from the thread's checkout", async () => {
  const reply = message("Here: ![Home](shots/home.png) and [settings](/tmp/settings.png).", NOW, "assistant");
  const plain = message("No pictures here.", NOW + 1, "assistant");
  const state = workspace({
    threads: [task("task-1", { projectId: "project-app", worktreeId: "wt-1", messages: [message("show me", NOW - 1), reply, plain] })],
    projects: [{ id: "project-app", root: "/code/app", workspaceId: "ws-app" }],
    worktrees: [{ id: "wt-1", projectId: "project-app", root: "/code/app-wt", workspaceId: "ws-wt", baseCommit: "abc", createdAt: NOW, lastUsedAt: NOW }],
    currentId: "task-1",
  });
  const shown = required(projectMobileView(state, NOW).thread).messages;
  assert.deepEqual(shown.map((item) => item.id), [undefined, reply.id, undefined], "only a reply that may link images carries its ID");

  const reads: unknown[][] = [];
  const bridge: MobileBridgeHost = { ...host(state).bridge, read: reader({
    readMessageImage: async (...args) => { reads.push(args); return { data: "iVBORw0KGgo=", contentType: "image/png" }; },
  }) };
  const ask = (requestId: string, href: string, messageId = reply.id, preview?: boolean) =>
    answerMobileRequest(bridge, request({ type: "mobile.request", requestId, sessionId: "s1", op: "query", query: { kind: "image", taskId: "task-1", messageId, href, ...(preview === undefined ? {} : { preview }) } }));
  assert.deepEqual(await ask("i1", "shots/home.png", reply.id, true), { type: "mobile.response", requestId: "i1", ok: true, result: { data: "iVBORw0KGgo=", contentType: "image/png" } });
  assert.equal((await ask("i2", "/tmp/settings.png")).ok, true);
  assert.deepEqual(reads, [
    ["shots/home.png", "/code/app-wt", reply.id, true, "task-1"],
    ["/tmp/settings.png", "/code/app-wt", reply.id, false, "task-1"],
  ], "a relative link resolves against the checkout the thread works in");
  assert.equal((await ask("i3", "/etc/secret.png")).ok, false, "an image the reply does not link is refused");
  assert.equal((await ask("i4", "shots/home.png", plain.id)).ok, false, "another reply's ID does not reach this one's images");
  assert.equal(reads.length, 2);
});
