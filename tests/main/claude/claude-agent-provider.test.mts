import { temporaryDirectory } from "../../support/temporary-directory.mts";
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query, type Options, type PermissionMode, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { test, vi } from "vitest";
import { ClaudeAgentProvider, claudeExecutable, discoverClaudeCommands, discoverClaudeModels } from "../../../src/main/claude/claude-agent-provider.mts";
import type { WorkflowReport } from "../../../src/contracts/ipc.ts";
import type { GoalReport } from "../../../src/contracts/ipc.ts";
import type { AgentModel } from "../../../src/domain/agent-engine.ts";
import type { ExecutionPolicy, ToolIntent } from "../../../src/domain/run.ts";
import type { ProviderEvent, ProviderRunInput } from "../../../src/main/agent/agent-provider.mts";
import type { AutomationBridge } from "../../../src/main/tools/automation.mts";
import type { ThreadBridge } from "../../../src/main/tools/threads.mts";
import { SessionPool } from "../../../src/main/agent/session-pool.mts";
import { SIDE_CHAT_INSTRUCTIONS } from "../../../src/main/agent/side-chat-instructions.mts";
import { input, liveQueryFactory, liveTurn, poolQueryFactory, poolTurn, queryFactory, tick, turn, type LiveQueryCapture, type PoolCapture, type QueryCapture } from "../../support/claude-session.mjs";

function optionsOf(capture: QueryCapture): Options {
  const options = capture.options?.options;
  assert.ok(options);
  return options;
}

function systemAppend(options: Options): string {
  const prompt = options.systemPrompt;
  assert.ok(prompt && typeof prompt === "object" && !Array.isArray(prompt) && "append" in prompt);
  return prompt.append ?? "";
}

const liveCapture = (): LiveQueryCapture => ({ opens: 0, sent: [] });
const poolCapture = (): PoolCapture => ({ sessions: [] });
const toolContext = (toolUseID: string) => ({ toolUseID, signal: new AbortController().signal, requestId: toolUseID });

async function useTool(canUseTool: NonNullable<Options["canUseTool"]>, name: string, toolInput: Record<string, unknown>, toolUseID = name) {
  const result = await canUseTool(name, toolInput, toolContext(toolUseID));
  assert.ok(result);
  return result;
}

test("the app runs the Claude Code the user installed, and finds none when it is not on the path", async () => {
  const folder = await temporaryDirectory(path.join(os.tmpdir(), "aicodingtool-path-"));
  const executable = path.join(folder, "claude");
  await writeFile(executable, "");
  await chmod(executable, 0o755);
  const original = process.env.PATH;
  try {
    process.env.PATH = folder;
    assert.equal(claudeExecutable(), executable);
    process.env.PATH = path.join(folder, "empty");
    assert.equal(claudeExecutable(), undefined);
  } finally {
    process.env.PATH = original;
  }
});

/** Rows as Claude Code prints them: short names, full names, and the wider-context variants of both. */
function modelSession(rows: { value: string; resolvedModel?: string }[], capture: { closed?: boolean } = {}) {
  return () => ({
    supportedModels: async () => rows,
    close: () => { capture.closed = true; },
  } as unknown as Query);
}

test("model discovery matches a catalogue model by its short name, its full name, or a wider-context variant", async () => {
  const capture: { closed?: boolean } = {};
  const models = await discoverClaudeModels(modelSession([
    { value: "opus[1m]", resolvedModel: "claude-opus-5[1m]" },
    { value: "claude-fable-5[1m]", resolvedModel: "claude-fable-5" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5" },
  ], capture));

  assert.deepEqual(models, ["fable", "opus", "sonnet"], "the catalogue order is kept, and Haiku is absent because no row offers it");
  assert.equal(capture.closed, true, "the session only lives for the question");
});

test("a Claude that will not answer which models it runs is offered all of them rather than none", async () => {
  assert.equal(await discoverClaudeModels(() => { throw new Error("spawn ENOENT"); }), undefined);
  assert.equal(await discoverClaudeModels(modelSession([{ value: "some-other-model" }])), undefined, "a list that matches nothing is treated the same way");
});

test("command discovery initializes an idle workspace session and closes it", async () => {
  const capture: QueryCapture = {};
  const commands = [{ name: "pdf", description: "Work with PDFs", argumentHint: "<file>" }, { name: "compact", description: "Summarize", argumentHint: "", builtin: true }];
  const result = await discoverClaudeCommands("/tmp/project", false, (options) => {
    capture.options = options;
    return {
      supportedCommands: async () => commands,
      close: () => { capture.closed = true; },
    } as unknown as Query;
  });

  assert.deepEqual(result, [{ name: "pdf", description: "Work with PDFs", argumentHint: "<file>", skill: true }, { name: "compact", description: "Summarize", argumentHint: "" }]);
  assert.ok(capture.options && typeof capture.options.prompt !== "string");
  assert.equal(typeof capture.options.prompt[Symbol.asyncIterator], "function");
  assert.deepEqual(optionsOf(capture).settingSources, ["user", "project", "local"]);
  assert.equal(optionsOf(capture).skills, "all");
  assert.equal(capture.closed, true);
});

test("Claude query options follow run policy and workspace settings", async () => {
  const cases = [
    { policy: "confirm", permissionMode: "default", bypass: false },
    { policy: "plan", permissionMode: "plan", bypass: false },
    { policy: "allow-edits", permissionMode: "acceptEdits", bypass: false },
    { policy: "autonomous", permissionMode: "auto", bypass: false },
    { policy: "bypass", permissionMode: "bypassPermissions", bypass: true },
  ] satisfies { policy: ExecutionPolicy; permissionMode: PermissionMode; bypass: boolean }[];
  for (const { policy, permissionMode, bypass } of cases) {
    const capture: QueryCapture = {};
    const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([], capture) });
    assert.deepEqual(await provider.execute(input({ policy })), { status: "succeeded" });
    assert.equal(optionsOf(capture).permissionMode, permissionMode);
    assert.equal(optionsOf(capture).allowDangerouslySkipPermissions, bypass ? true : undefined);
    assert.equal(capture.closed, true);
  }

  const capture: QueryCapture = {};
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([], capture) });
  await provider.execute(input({
    projectless: true,
    model: "opus",
    effort: "xhigh",
    continuation: { provider: "claude", value: "session-1" },
  }));
  const options = optionsOf(capture);
  assert.deepEqual(options.settingSources, ["user"]);
  assert.equal(options.model, "opus");
  assert.equal(options.effort, "xhigh");
  assert.equal(options.resume, "session-1");
  assert.deepEqual(options.betas, ["context-1m-2025-08-07"]);
  assert.equal(options.skills, "all");
  assert.equal(options.forwardSubagentText, true);
  assert.equal(options.includePartialMessages, true);
  assert.match(systemAppend(options), /workspace files as \[label\]\(\/absolute\/path:line\)/);
  assert.ok(!systemAppend(options).includes(SIDE_CHAT_INSTRUCTIONS), "main threads keep their existing task scope");
  assert.equal(options.settings, undefined, "a run with no style named leaves the user's own settings alone");
});

test("Claude streams only complete Markdown blocks and does not repeat final text", async () => {
  const emitted: ProviderEvent[] = [];
  const messageId = "api-message-streamed";
  const delta = (text: string) => ({
    type: "stream_event",
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });
  const fullText = "## First\n\nParagraph with **bold**.\n\n```ts\nconst x = 1;\n\n```\n";
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([
    { type: "stream_event", uuid: crypto.randomUUID(), parent_tool_use_id: null, event: { type: "message_start", message: { id: messageId } } },
    delta("## Fi"),
    delta("rst\n\nParagraph with **bo"),
    delta("ld**.\n\n```ts\nconst x = 1;\n\n"),
    delta("```\n"),
    {
      type: "assistant",
      uuid: "different-final-wrapper-uuid",
      parent_tool_use_id: null,
      message: { id: messageId, model: "claude-sonnet", usage: { input_tokens: 1 }, content: [{ type: "text", text: fullText }] },
    },
  ]) });

  assert.deepEqual(await provider.execute(input({ emit: (event) => emitted.push(event) })), { status: "succeeded" });
  assert.deepEqual(emitted, [
    { type: "assistant-tail", messageId, text: "## Fi" },
    { type: "assistant", messageId, text: "## First\n\n", append: true },
    { type: "assistant-tail", messageId, text: "Paragraph with **bo" },
    { type: "assistant", messageId, text: "Paragraph with **bold**.\n\n", append: true },
    { type: "assistant-tail", messageId, text: "```ts\nconst x = 1;\n\n" },
    { type: "assistant", messageId, text: "```ts\nconst x = 1;\n\n```\n", append: true },
    { type: "assistant-tail", messageId, text: "" },
    { type: "spend", tokens: 1 },
    { type: "usage", tokens: 1, limit: 1_000_000, model: "claude-sonnet" },
  ]);
});

test("Claude reports its native goal as thread state", async () => {
  const goals: GoalReport[] = [];
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([
    { type: "active_goal", uuid: "goal-1", session_id: "session-1", value: { condition: "All checks pass", iterations: 2, set_at: 1, tokens_at_start: 10, last_reason: "One check still fails" } },
    { type: "active_goal", uuid: "goal-2", session_id: "session-1", value: null },
  ]) });

  await provider.execute(input({ reportGoal: (report) => goals.push(report) }));

  assert.deepEqual(goals, [
    { type: "goal.changed", goal: null },
    { type: "goal.changed", goal: { objective: "All checks pass", status: "active", iterations: 2, lastReason: "One check still fails" } },
    { type: "goal.changed", goal: null },
  ]);
});

test("reported context usage tracks the widest window the chosen model offers", async () => {
  const assistant = {
    type: "assistant",
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    message: { id: "api-message", model: "claude-model", usage: { input_tokens: 1 }, content: [] },
  };
  const cases = [["fable", 1_000_000], ["opus", 1_000_000], ["sonnet", 1_000_000], ["haiku", 200_000]] satisfies [AgentModel, number][];
  for (const [model, limit] of cases) {
    const emitted: ProviderEvent[] = [];
    const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([assistant]) });
    await provider.execute(input({ model, emit: (event) => emitted.push(event) }));
    assert.deepEqual(emitted.filter((event) => event.type === "usage"), [{ type: "usage", tokens: 1, limit, model: "claude-model" }]);
  }
});

test("a synthetic reply leaves the reported context usage alone", async () => {
  const emitted: ProviderEvent[] = [];
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: { id: "api-message", model: "claude-sonnet", usage: { input_tokens: 40_000 }, content: [] },
    },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: "synthetic-message",
        model: "<synthetic>",
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        content: [{ type: "text", text: "6 MCP server(s): 2 connected." }],
      },
    },
  ]) });
  await provider.execute(input({ emit: (event) => emitted.push(event) }));

  assert.deepEqual(emitted.filter((event) => event.type === "usage"), [
    { type: "usage", tokens: 40_000, limit: 1_000_000, model: "claude-sonnet" },
  ]);
  assert.ok(emitted.some((event) => event.type === "assistant" && event.text === "6 MCP server(s): 2 connected."));
});

test("Claude keeps complex Markdown fences intact across adversarial chunk boundaries", async () => {
  const cases = [
    {
      name: "fenced code nested in a list",
      chunks: [
        "Before.\n\n- Example:\n\n    ```ts\n    const first = 1;\n",
        "\n    const second = 2;\n",
        "    ```\n\nAfter.",
      ],
      expected: [
        "Before.\n\n- Example:\n\n",
        "    ```ts\n    const first = 1;\n\n    const second = 2;\n    ```\n\n",
        "After.",
      ],
    },
    {
      name: "four-backtick fence containing a triple-backtick fence",
      chunks: ["``", "``md\n```ts\nconst value = 1;\n", "```\n\nStill outer.\n```", "`\n\nDone."],
      expected: ["````md\n```ts\nconst value = 1;\n```\n\nStill outer.\n````\n\n", "Done."],
    },
    {
      name: "tilde fence with CRLF newlines",
      chunks: ["~~~ts\r\nconst first = 1;\r", "\n\r\nconst second = 2;\r\n", "~~~\r\n\r\nTail."],
      expected: ["~~~ts\r\nconst first = 1;\r\n\r\nconst second = 2;\r\n~~~\r\n\r\n", "Tail."],
    },
    {
      name: "unterminated final fence",
      chunks: ["Intro.\n\n```ts\nconst delayed =", " true;"],
      expected: ["Intro.\n\n", "```ts\nconst delayed = true;"],
    },
  ];

  for (const scenario of cases) {
    const emitted: ProviderEvent[] = [];
    /** What the UI shows is the committed blocks plus the tail, so together they must never lag or repeat. */
    let committed = "";
    let chunk = 0;
    const track = (event: ProviderEvent) => {
      if (event.type === "assistant") committed += event.text;
      if (event.type === "assistant-tail") {
        assert.equal(committed + event.text, scenario.chunks.slice(0, ++chunk).join(""), `${scenario.name} after chunk ${chunk}`);
      }
    };
    const messageId = `complex-${scenario.name}`;
    const fullText = scenario.chunks.join("");
    const messages = [
      { type: "stream_event", uuid: crypto.randomUUID(), parent_tool_use_id: null, event: { type: "message_start", message: { id: messageId } } },
      ...scenario.chunks.map((text) => ({ type: "stream_event", uuid: crypto.randomUUID(), parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } })),
      { type: "assistant", uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id: messageId, model: "claude-sonnet", usage: { input_tokens: 1 }, content: [{ type: "text", text: fullText }] } },
    ];

    const provider = new ClaudeAgentProvider({ queryFactory: queryFactory(messages) });
    await provider.execute(input({ emit: (event) => { track(event); emitted.push(event); } }));
    assert.deepEqual(emitted.filter((event) => event.type === "assistant").map((event) => event.text), scenario.expected, scenario.name);
    assert.equal(chunk, scenario.chunks.length, `${scenario.name} reports a tail for every chunk`);
  }
});

test("the channel tool table is the only thing a side chat is short of", async () => {
  const automations = { list: async () => [], read: async () => null, save: async () => ({}), update: async () => ({}), remove: async () => true } as unknown as AutomationBridge;
  const threads = { list: async () => [], read: async () => null, start: async () => ({}), message: async () => ({}), wait: async () => ({}), stop: async () => true, archive: async () => true } as unknown as ThreadBridge;

  const main: QueryCapture = {};
  await new ClaudeAgentProvider({ queryFactory: queryFactory([], main) }).execute(input({ automations, threads }));
  const side: QueryCapture = {};
  await new ClaudeAgentProvider({ queryFactory: queryFactory([], side) }).execute(input({ channel: "side", automations, threads }));

  assert.deepEqual(optionsOf(main).disallowedTools, ["AskUserQuestion", "EnterWorktree", "ExitWorktree"], "a thread's checkout changes only through the app");
  assert.deepEqual(optionsOf(side).disallowedTools, [
    "AskUserQuestion", "EnterWorktree", "ExitWorktree",
    ...["schedule", "update", "stop", "notify", "nothing_to_report"].map((name) => `mcp__aicodingtool-automation__${name}`),
    "mcp__aicodingtool-threads__move_to_worktree",
  ], "a side chat reads automations, writes none, raises nothing where nothing could be read, and has no checkout to move");

  assert.deepEqual(
    Object.keys(optionsOf(side).mcpServers ?? {}).sort(),
    Object.keys(optionsOf(main).mcpServers ?? {}).sort(),
    "every other server a run gets, a side chat gets",
  );
  assert.equal(optionsOf(side).tools, undefined, "no tool allowlist narrows a side chat");
  assert.deepEqual(
    Object.keys(optionsOf(main).mcpServers ?? {}).sort(),
    ["aicodingtool-automation", "aicodingtool-threads"],
    "Claude reads skills through its own Skill tool, so the app serves it none",
  );
});

test("side chats receive their own task boundary on start, fork, and resume while keeping their policy and tools", async () => {
  const cases: Partial<ProviderRunInput>[] = [
    {},
    { continuation: { provider: "claude", value: "main-session" }, forkContinuation: true },
    { continuation: { provider: "claude", value: "side-session" } },
  ];
  for (const continuation of cases) {
    const capture: QueryCapture = {};
    const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([], capture) });
    await provider.execute(input({ channel: "side", policy: "autonomous", ...continuation }));

    const options = optionsOf(capture);
    assert.equal(options.resume, continuation.continuation?.value);
    assert.equal(options.forkSession, continuation.forkContinuation);
    assert.ok(systemAppend(options).includes(SIDE_CHAT_INSTRUCTIONS));
    assert.equal(options.permissionMode, "auto");
    assert.equal(options.tools, undefined, "a side chat is limited by its policy, not by a tool list");
  }
});

test("Claude receives bundled computer-use MCP or the internal setup tool", async () => {
  const availableCapture: QueryCapture = {};
  await new ClaudeAgentProvider({ queryFactory: queryFactory([], availableCapture) }).execute(input({
    computerUse: { status: "available", mcp: { command: "/app/cua-driver", args: ["mcp", "--embedded"], env: { CUA_DRIVER_EMBEDDED: "1" } } },
  }));
  assert.deepEqual(optionsOf(availableCapture).mcpServers?.["cua-driver"], {
    type: "stdio",
    command: "/app/cua-driver",
    args: ["mcp", "--embedded"],
    env: { CUA_DRIVER_EMBEDDED: "1" },
  });

  const setup = await liveTurn({ computerUse: { status: "setup-required" } });
  assert.equal(setup.mcpServers?.["aicodingtool-computer-use"]?.type, "sdk");
  assert.equal((await useTool(setup.canUseTool, "mcp__aicodingtool-computer-use__request_setup", {}, "setup-1")).behavior, "allow");
  await setup.end();
});

test("autonomous runs allow bundled computer use without bypassing other tool approvals", async () => {
  const authorized: string[] = [];
  const live = await liveTurn({
    policy: "autonomous",
    computerUse: { status: "available", mcp: { command: "/app/cua-driver", args: [], env: {} } },
    authorize: async (intent) => { authorized.push(intent.name); return "allow"; },
  });

  assert.equal((await useTool(live.canUseTool, "mcp__cua-driver__click", {}, "cua-1")).behavior, "allow");
  assert.deepEqual(authorized, []);
  assert.equal((await useTool(live.canUseTool, "Bash", {}, "bash-1")).behavior, "allow");
  assert.deepEqual(authorized, ["Bash"]);
  await live.end();
});

test("bypass runs allow every tool without consulting the approval gate", async () => {
  const authorized: string[] = [];
  const live = await liveTurn({
    policy: "bypass",
    authorize: async (intent) => { authorized.push(intent.name); return "deny"; },
  });

  assert.equal((await useTool(live.canUseTool, "Bash", {}, "bash-1")).behavior, "allow");
  assert.deepEqual(authorized, []);
  await live.end();
});

test("Claude messages translate to provider events and normalized tool intents", async () => {
  const emitted: ProviderEvent[] = [];
  const capture: QueryCapture = {};
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([
    { type: "system", subtype: "init", session_id: "session-2" },
    { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 190_000, post_tokens: 40_000 } },
    { type: "system", subtype: "status", status: "compacting" },
    { type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "compact failed" },
    {
      type: "assistant",
      uuid: "message-1",
      message: {
        model: "claude-sonnet",
        usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 },
        content: [
          { type: "text", text: "hello" },
          { type: "text", text: "  " },
          { type: "tool_use", id: "edit-1", name: "Edit", input: { file_path: "/tmp/project/a.ts" } },
        ],
      },
    },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ], capture) });

  assert.deepEqual(await provider.execute(input({ emit: (event) => emitted.push(event) })), { status: "succeeded" });
  assert.deepEqual(emitted, [
    { type: "continuation", continuation: { provider: "claude", value: "session-2" } },
    { type: "compaction", trigger: "auto", preTokens: 190_000, postTokens: 40_000 },
    { type: "compaction-status", compacting: true },
    { type: "compaction-status", compacting: false, error: "compact failed" },
    { type: "spend", tokens: 17 },
    { type: "assistant", messageId: "message-1", text: "hello" },
    { type: "tool", intent: { toolId: "edit-1", name: "Edit", input: { file_path: "/tmp/project/a.ts" }, writePath: "/tmp/project/a.ts" } },
    { type: "usage", tokens: 17, limit: 1_000_000, model: "claude-sonnet" },
  ]);

  const intents: ToolIntent[] = [];
  const live = await liveTurn({ authorize: async (intent) => { intents.push(intent); return intent.name === "NotebookEdit" ? "allow" : "deny"; } });
  const allow = await useTool(live.canUseTool, "NotebookEdit", { notebook_path: "/tmp/project/a.ipynb" }, "tool-1");
  const deny = await useTool(live.canUseTool, "Bash", { command: "pwd" }, "tool-2");
  assert.equal(allow.behavior, "allow");
  assert.equal(deny.behavior, "deny");
  assert.deepEqual(intents, [
    { toolId: "tool-1", name: "NotebookEdit", input: { notebook_path: "/tmp/project/a.ipynb" }, writePath: "/tmp/project/a.ipynb" },
    { toolId: "tool-2", name: "Bash", input: { command: "pwd" } },
  ]);
  await live.end();
});

test("a skill invocation is named after the skill it runs", async () => {
  const emitted: ProviderEvent[] = [];
  const provider = new ClaudeAgentProvider({ queryFactory: queryFactory([
    {
      type: "assistant",
      uuid: "message-1",
      message: {
        model: "claude-sonnet",
        usage: { input_tokens: 1 },
        content: [
          { type: "tool_use", id: "skill-1", name: "Skill", input: { skill: "quality-check", args: "--report-only" } },
          { type: "tool_use", id: "skill-2", name: "Skill", input: {} },
        ],
      },
    },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ]) });

  await provider.execute(input({ emit: (event) => emitted.push(event) }));
  assert.deepEqual(emitted.filter((event) => event.type === "tool").map((event) => event.intent.name), ["Skill: quality-check", "Skill"]);
});

test("automation tools bypass approval so a scheduled run can stop itself unattended", async () => {
  const asked: string[] = [];
  const { canUseTool, end } = await liveTurn({
    automations: { read: async () => null, list: async () => [], save: async () => ({}), update: async () => ({}), remove: async () => true } as unknown as AutomationBridge,
    authorize: async (intent) => { asked.push(intent.name); return "deny"; },
  });

  for (const name of ["mcp__aicodingtool-automation__schedule", "mcp__aicodingtool-automation__stop", "mcp__aicodingtool-automation__status"]) {
    assert.equal((await useTool(canUseTool, name, {})).behavior, "allow", name);
  }
  assert.equal((await useTool(canUseTool, "Bash", { command: "pwd" }, "bash-1")).behavior, "deny");
  assert.deepEqual(asked, ["Bash"], "no automation tool ever waited on a human");
  await end();
});

test("Claude failures, exceptions, and aborts close the query", async () => {
  const failureCapture: QueryCapture = {};
  const failure = new ClaudeAgentProvider({ queryFactory: queryFactory([{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["one", "two"] }], failureCapture) });
  assert.deepEqual(await failure.execute(input()), { status: "failed", message: "one\ntwo" });
  assert.equal(failureCapture.closed, true);

  let exceptionClosed = false;
  const exception = new ClaudeAgentProvider({ queryFactory: () => ({
    async *[Symbol.asyncIterator]() { throw new Error("stream broke"); },
    close() { exceptionClosed = true; },
  } as unknown as Query) });
  assert.deepEqual(await exception.execute(input()), { status: "failed", message: "stream broke" });
  assert.equal(exceptionClosed, true);

  const abortController = new AbortController();
  abortController.abort();
  const aborted = new ClaudeAgentProvider({ queryFactory: queryFactory([]) });
  assert.deepEqual(await aborted.execute(input({ abortController })), { status: "cancelled" });
});

/** Drains the run's input stream alongside its output, the way the SDK does. */
type StreamingCapture = QueryCapture & {
  sent: SDKUserMessage["message"]["content"][];
  /** What each message asked the agent to do with it, which is what tells a steered one apart. */
  priorities?: SDKUserMessage["priority"][];
};

function streamingQueryFactory(messages: readonly unknown[], capture: StreamingCapture = { sent: [] }): typeof query {
  return (options): Query => {
    capture.options = options;
    capture.sent = [];
    capture.priorities = [];
    const draining = (async () => {
      for await (const message of options.prompt as AsyncIterable<SDKUserMessage>) {
        capture.sent.push(message.message.content);
        capture.priorities?.push(message.priority);
      }
    })();
    return {
      async *[Symbol.asyncIterator]() {
        await Promise.race([draining, new Promise((resolve) => setImmediate(resolve))]);
        for (const message of messages) yield message as SDKMessage;
      },
      close() {
        capture.closed = true;
      },
    } as unknown as Query;
  };
}

test("a steered message joins the run's input stream and only then counts as delivered", async () => {
  const capture: StreamingCapture = { sent: [] };
  const emitted: ProviderEvent[] = [];
  const steered = [{ messageId: "message-1", prompt: "check the tests too" }];
  const steering = { next: async () => steered.shift() ?? null };
  const provider = new ClaudeAgentProvider({ queryFactory: streamingQueryFactory([], capture) });

  assert.deepEqual(await provider.execute(input({ steering, emit: (event) => emitted.push(event) })), { status: "succeeded" });
  assert.deepEqual(capture.sent, ["inspect the app", "check the tests too"]);
  assert.deepEqual(emitted.filter((event) => event.type === "steered"), [{ type: "steered", messageId: "message-1" }]);
  assert.deepEqual(
    capture.priorities,
    [undefined, "now"],
    "the run's own prompt takes its turn; the steered one asks to join the turn already going",
  );
});

test("messages steered into one turn are answered together, so the run waits for one turn more however many there were", async () => {
  const steered = [{ messageId: "message-1", prompt: "say BANANA" }, { messageId: "message-2", prompt: "say MANGO" }];
  const steering = { next: async () => steered.shift() ?? null };
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });

  const run = provider.execute(input({ steering }));
  while (capture.sent.length < 3) await tick();
  /** The turn the steering cut short reports first, and what it says is not the run's answer. */
  capture.emit!({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] result_type=user"] });
  capture.emit!({ type: "result", subtype: "success", is_error: false, result: "BANANA MANGO" });
  assert.deepEqual(await run, { status: "succeeded" });
  provider.closeAll();
});

test("a run ends on its turn's result even though its input stream stays open", async () => {
  const provider = new ClaudeAgentProvider({ queryFactory: streamingQueryFactory([{ type: "result", subtype: "success", is_error: false, result: "done" }]) });

  assert.deepEqual(await provider.execute(input()), { status: "succeeded" });
});

test("a second turn keeps the session the first one warmed, and takes its settings as changes", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });

  const first = await turn(capture, provider.execute(input()), { type: "system", subtype: "init", session_id: "session-1" });
  assert.deepEqual(first, { status: "succeeded" });
  assert.equal(capture.opens, 1);

  const continuation = { provider: "claude", value: "session-1" } as const;
  const second = await turn(capture, provider.execute(input({ continuation, model: "sonnet", effort: "low", policy: "autonomous", prompt: "and again" })));
  assert.deepEqual(second, { status: "succeeded" });
  assert.equal(capture.opens, 1, "the warm session answers the second turn, so nothing is spawned or resumed");
  assert.deepEqual(capture.sent, ["inspect the app", "and again"]);
  assert.deepEqual([capture.model, capture.settings, capture.mode], ["sonnet", { effortLevel: "low" }, "auto"]);

  provider.closeAll();
  assert.equal(capture.closed, true);
});

test("a session is only reused for the thread and the conversation it belongs to", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });
  const continuation = { provider: "claude", value: "session-1" } as const;
  await turn(capture, provider.execute(input()), { type: "system", subtype: "init", session_id: "session-1" });

  const cases: [string, Partial<ProviderRunInput>][] = [
    ["another thread", { taskId: "task-2", continuation }],
    ["a fork of the same session", { continuation, forkContinuation: true }],
    ["a different session", { continuation: { provider: "claude", value: "session-9" } }],
    ["a different checkout", { continuation, workspaceRoot: "/tmp/worktree" }],
  ];
  for (const [reason, overrides] of cases) {
    const opens = capture.opens;
    await turn(capture, provider.execute(input(overrides)), { type: "system", subtype: "init", session_id: "session-1" });
    assert.equal(capture.opens, opens + 1, reason);
  }
  provider.closeAll();
});

test("cancelling a turn interrupts it and leaves the session alive", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });
  const abortController = new AbortController();
  const running = provider.execute(input({ abortController }));

  await tick();
  abortController.abort();
  capture.emit!({ type: "result", subtype: "success", is_error: false, result: "stopped" });
  assert.deepEqual(await running, { status: "cancelled" });
  assert.equal(capture.interrupted, true);
  assert.equal(capture.closed, undefined, "an interrupted turn does not take the session's processes with it");
  provider.closeAll();
});

test("reading other threads needs no approval, but starting or stopping one does", async () => {
  const asked: string[] = [];
  const { canUseTool, mcpServers, end } = await liveTurn({
    threads: { list: async () => [], read: async () => ({}), wait: async () => ({}), command: async () => ({ thread: null }) } as unknown as ThreadBridge,
    authorize: async (intent) => { asked.push(intent.name); return "deny"; },
  });
  assert.equal(mcpServers?.["aicodingtool-threads"]?.type, "sdk");
  for (const name of ["mcp__aicodingtool-threads__list_threads", "mcp__aicodingtool-threads__read_thread", "mcp__aicodingtool-threads__wait_for_thread"]) {
    assert.equal((await useTool(canUseTool, name, {})).behavior, "allow", name);
  }
  for (const name of ["mcp__aicodingtool-threads__start_thread", "mcp__aicodingtool-threads__archive_thread", "mcp__aicodingtool-threads__stop_thread"]) {
    assert.equal((await useTool(canUseTool, name, {})).behavior, "deny", name);
  }
  assert.deepEqual(asked, ["mcp__aicodingtool-threads__start_thread", "mcp__aicodingtool-threads__archive_thread", "mcp__aicodingtool-threads__stop_thread"]);
  await end();
});

test("a workflow keeps reporting between the turns of the session it runs under", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });
  const reported: WorkflowReport[] = [];
  const reportWorkflow = (report: WorkflowReport) => { reported.push(report); };

  await turn(capture, provider.execute(input({ reportWorkflow })),
    { type: "system", subtype: "init", session_id: "session-1" },
    { type: "system", subtype: "task_started", task_type: "local_workflow", task_id: "wf-1", workflow_name: "review-changes", description: "Review changed files" });

  capture.emit!({
    type: "system",
    subtype: "task_progress",
    task_id: "wf-1",
    workflow_progress: [
      { type: "workflow_phase", index: 0, title: "Review" },
      { type: "workflow_agent", index: 0, label: "review:bugs", state: "progress", startedAt: 5 },
    ],
    usage: { total_tokens: 1_200, tool_uses: 4 },
  });
  capture.emit!({ type: "system", subtype: "task_notification", task_id: "wf-1", status: "completed", summary: "Dynamic workflow completed" });
  await tick();
  await tick();

  assert.deepEqual(reported.map((report) => report.type), [
    "workflow.started",
    "workflow.progress",
    "workflow.finished",
  ], "a workflow with no turn to report under still reports");
  const finished = reported[2];
  assert.ok(finished?.type === "workflow.finished");
  assert.equal(finished.status, "completed");

  const continuation = { provider: "claude", value: "session-1" } as const;
  await turn(capture, provider.execute(input({ continuation, reportWorkflow, prompt: "and again" })),
    { type: "system", subtype: "task_started", task_type: "local_workflow", task_id: "wf-2", workflow_name: "migrate", description: "Migrate call sites" });

  assert.equal(capture.opens, 1);
  assert.deepEqual(reported.at(-1), { type: "workflow.started", id: "wf-2", name: "migrate", description: "Migrate call sites" });
  provider.closeAll();
});

test("a session closing under a workflow reports the workflow stopped", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });
  const reported: WorkflowReport[] = [];

  await turn(capture, provider.execute(input({ reportWorkflow: (report) => reported.push(report) })),
    { type: "system", subtype: "task_started", task_type: "local_workflow", task_id: "wf-1", workflow_name: "review-changes", description: "Review changed files" });

  provider.closeAll();
  await tick();

  assert.deepEqual(reported.at(-1), { type: "workflow.finished", id: "wf-1", status: "stopped", summary: "" },
    "a workflow the session took with it does not wait on a notification that can never come");
});

test("a background process is stopped through the thread's session, after its run has ended", async () => {
  const capture = liveCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });

  assert.equal(provider.stopProcess("task-1", "bash-1"), false, "no session, nothing to stop");
  await turn(capture, provider.execute(input()));
  assert.equal(provider.stopProcess("task-gone", "bash-1"), false);
  assert.equal(provider.stopProcess("task-1", "wf-1"), true, "the session outlives the run, so the workflow it holds is still reachable");
  await tick();
  assert.deepEqual(capture.stopped, ["wf-1"]);
  provider.closeAll();
});

/** The level the agent process reports its live tasks as: the whole set, every time it changes. */
const running = (...ids: string[]) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: ids.map((id) => ({ task_id: id, task_type: "local_workflow", description: "Review changed files" })),
});

test("a session with work still running outlives the idle deadline, and is let go once the work stops", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.onTestFinished(() => { vi.useRealTimers(); });
  const capture = poolCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: poolQueryFactory(capture), pool: new SessionPool(5) });

  const { session } = await poolTurn(provider, capture, {}, running("wf-1"));
  await vi.advanceTimersByTimeAsync(60);
  assert.equal(session.closed, false, "the workflow the turn left running is not on the turn's clock");

  session.emit(running());
  await vi.advanceTimersByTimeAsync(60);
  assert.equal(session.closed, true, "the session is handed back once nothing is running under it");
});

test("a session with work still running is passed over when the pool has to let one go", async () => {
  const capture = poolCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: poolQueryFactory(capture) });

  await poolTurn(provider, capture, {}, running("wf-1"));
  for (const taskId of ["task-2", "task-3", "task-4", "task-5"]) await poolTurn(provider, capture, { taskId });

  const [workflow, oldestIdle] = capture.sessions;
  assert.ok(workflow && oldestIdle);
  assert.equal(workflow.closed, false, "the least recently used session is still running a workflow");
  assert.equal(oldestIdle.closed, true, "the pool gives up the oldest session with nothing running instead");
  provider.closeAll();
});

test("work outstanding when a run is cancelled holds the session no longer than the work does", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.onTestFinished(() => { vi.useRealTimers(); });
  const capture = poolCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: poolQueryFactory(capture), pool: new SessionPool(5) });
  const abortController = new AbortController();

  const cancelled = provider.execute(input({ abortController }));
  await tick();
  const [session] = capture.sessions;
  assert.ok(session);
  session.emit(running("wf-1"));
  await tick();
  abortController.abort();
  session.emit({ type: "result", subtype: "success", is_error: false, result: "stopped" });
  assert.deepEqual(await cancelled, { status: "cancelled" });

  await vi.advanceTimersByTimeAsync(60);
  assert.equal(session.closed, false, "cancelling the turn does not cancel what it left running");
  session.emit(running());
  await vi.advanceTimersByTimeAsync(60);
  assert.equal(session.closed, true, "and the session is not pinned once that work stops");
});

test("a turn that fails gives its session up even with work outstanding", async () => {
  const capture = poolCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: poolQueryFactory(capture), pool: new SessionPool(5) });

  const failing = provider.execute(input());
  await tick();
  const [session] = capture.sessions;
  assert.ok(session);
  session.emit(running("wf-1"));
  session.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["broke"] });
  assert.deepEqual(await failing, { status: "failed", message: "broke" });
  assert.equal(session.closed, true);

  await poolTurn(provider, capture, { prompt: "and again" });
  assert.equal(capture.sessions.length, 2, "the failed session is not left in the pool to be reused or reaped");
  provider.closeAll();
});

test("quitting closes a session that still has work running", async () => {
  const capture = poolCapture();
  const provider = new ClaudeAgentProvider({ queryFactory: poolQueryFactory(capture) });

  const { session } = await poolTurn(provider, capture, {}, running("wf-1"));
  provider.closeAll();
  assert.equal(session.closed, true);
});
