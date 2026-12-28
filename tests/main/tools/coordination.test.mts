import assert from "node:assert/strict";
import { test } from "vitest";
import { z } from "zod";
import { coordinationTools, type CoordinationBridge } from "../../../src/main/tools/coordination.mts";
import type { DecisionRequest, MemoryChange, ProposalRequest } from "../../../src/domain/coordination.js";

type FakeCoordinationBridge = CoordinationBridge & { changes: MemoryChange[]; proposed: ProposalRequest[][] };

function fakeBridge(answer: (change: MemoryChange) => string = () => "Saved as [n1]. You and every thread you start from now on read it."): FakeCoordinationBridge {
  const changes: MemoryChange[] = [];
  const proposed: ProposalRequest[][] = [];
  return {
    changes,
    proposed,
    report: async () => ({ recorded: true, note: "" }),
    decide: async () => ({ recorded: true, note: "" }),
    answer: async () => ({ note: "" }),
    resolve: async () => ({ note: "" }),
    remember: async (change) => {
      changes.push(change);
      return { note: answer(change) };
    },
    propose: async (proposals) => {
      proposed.push(proposals);
      return { note: `Suggested ${proposals.length} threads.` };
    },
  };
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof coordinationTools>[number]["handler"]>>;
type TestTool = { handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };

function toolNamed(bridge: CoordinationBridge, name: string): TestTool {
  const definition = coordinationTools(bridge, "coordinator").find((entry) => entry.name === name);
  assert.ok(definition, `no ${name} tool`);
  return definition as unknown as TestTool;
}

const textOf = (result: ToolResult) => result.content.map((block) => block.text).join("");

test("a coordinator remembers, forgets and sets its purpose through its own memory", async () => {
  const bridge = fakeBridge();

  const saved = await toolNamed(bridge, "remember").handler({ text: "Propose threads before starting them" }, {});
  await toolNamed(bridge, "remember").handler({ text: "Start threads without proposing them", noteId: "n1" }, {});
  await toolNamed(bridge, "forget").handler({ noteId: "n3" }, {});
  await toolNamed(bridge, "set_purpose").handler({ purpose: "Ship the v2 reader" }, {});
  await toolNamed(bridge, "set_purpose").handler({ purpose: null }, {});

  assert.deepEqual(bridge.changes, [
    { kind: "remember", text: "Propose threads before starting them" },
    { kind: "edit", noteId: "n1", text: "Start threads without proposing them" },
    { kind: "forget", noteId: "n3" },
    { kind: "purpose", purpose: "Ship the v2 reader" },
    { kind: "purpose", purpose: null },
  ]);
  assert.equal(textOf(saved), "Saved as [n1]. You and every thread you start from now on read it.");
  assert.equal(saved.isError, undefined);
});

test("a memory change that cannot be made comes back as an error in its own words", async () => {
  const bridge: CoordinationBridge = { ...fakeBridge(), remember: async () => { throw new Error("Memory holds at most 30 notes. Forget one first."); } };

  const refused = await toolNamed(bridge, "remember").handler({ text: "One more" }, {});

  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), "Memory holds at most 30 notes. Forget one first.");
});

test("the tools hold notes and purposes to the limits the window writes them under", () => {
  const tools = coordinationTools(fakeBridge(), "coordinator");
  const accepts = (name: string, args: Record<string, unknown>) => z.object(tools.find((tool) => tool.name === name)!.input).safeParse(args).success;
  assert.equal(accepts("remember", { text: "x".repeat(501) }), false);
  assert.equal(accepts("remember", { text: "x".repeat(500) }), true);
  assert.equal(accepts("set_purpose", { purpose: "x".repeat(201) }), false);
  assert.equal(accepts("set_purpose", { purpose: null }), true);
});

test("a blank note is refused on its own field", () => {
  const input = z.object(coordinationTools(fakeBridge(), "coordinator").find((tool) => tool.name === "remember")!.input);
  assert.equal(input.safeParse({ text: " \n " }).success, false);
  assert.deepEqual(input.safeParse({ text: " Ask before merging\n" }).data, { text: "Ask before merging" });
});

test("a decision refuses a blank question, a blank label or a shared label on its own field and leaves a blank context or description out", async () => {
  const raised: DecisionRequest[] = [];
  const bridge: CoordinationBridge = { ...fakeBridge(), decide: async (request) => { raised.push(request); return { recorded: true, note: "" }; } };
  const tool = coordinationTools(bridge, "member").find((entry) => entry.name === "raise_decision")!;
  const input = z.object(tool.input);
  const option = { label: "Keep it" };
  assert.equal(input.safeParse({ question: "  ", options: [option] }).success, false);
  assert.equal(input.safeParse({ question: "Drop the cache?", options: [option, { label: " " }] }).success, false);
  assert.equal(input.safeParse({ question: "Drop the cache?", options: [option, { label: "keep it ", description: "For now" }] }).success, false, "two options cannot share a label");

  await (tool as unknown as TestTool).handler(input.parse({ question: "Drop the cache?", context: " ", options: [{ label: "Drop it", description: "\n", recommended: true }, option] }), {});

  assert.deepEqual(raised, [{ question: "Drop the cache?", options: [{ label: "Drop it", recommended: true }, { label: "Keep it" }] }]);
});

test("a thread's report holds a summary the window can save it with", () => {
  const input = z.object(coordinationTools(fakeBridge(), "member").find((tool) => tool.name === "report_status")!.input);
  assert.equal(input.safeParse({ state: "done", summary: "PR #42" }).success, true);
  assert.equal(input.safeParse({ state: "done", summary: "x".repeat(501) }).success, false);
  assert.equal(input.safeParse({ state: "done", summary: " \n" }).success, false, "a blank summary is refused on its own field");
});

test("a coordinator's suggestions carry start_thread's fields and a title, with a brief only once it is whole", async () => {
  const bridge = fakeBridge();
  const answer = await toolNamed(bridge, "propose_threads").handler({
    threads: [
      { title: "Fix the login flake", prompt: "Make the login test pass reliably.", intent: "fix the flaky login test", doneWhen: "it passes 50 runs", delivers: "pull-request", worktree: true, model: "gpt-6-luna", effort: "low", role: "implementer" },
      { title: "Survey the docs", prompt: "List what the docs miss.", intent: "find gaps in the docs", doneWhen: "a list exists", project: "docs", worktreeId: "wt-1", worktree: true },
    ],
  }, {});

  assert.deepEqual(bridge.proposed, [[
    { title: "Fix the login flake", prompt: "Make the login test pass reliably.", brief: { intent: "fix the flaky login test", doneWhen: "it passes 50 runs", delivers: "pull-request" }, worktree: true, model: "gpt-6-luna", effort: "low", role: "implementer" },
    { title: "Survey the docs", prompt: "List what the docs miss.", project: "docs", worktreeId: "wt-1" },
  ]]);
  assert.equal(textOf(answer), "Suggested 2 threads.");
});

test("a suggestion's optional field sent blank is left out, so the window checks each suggestion on its own", async () => {
  const bridge = fakeBridge();
  const input = z.object(coordinationTools(bridge, "coordinator").find((tool) => tool.name === "propose_threads")!.input);
  const brief = { intent: "fix the flaky login test", doneWhen: "it passes 50 runs", delivers: "pull-request" };
  const parsed = input.parse({
    threads: [
      { title: "Fix the login flake", prompt: "Make the login test pass reliably.", ...brief, project: " ", worktreeId: "  ", computer: "\n" },
      { title: "Survey the docs", prompt: "List what the docs miss.", ...brief, intent: " " },
    ],
  });

  await toolNamed(bridge, "propose_threads").handler(parsed, {});

  assert.deepEqual(bridge.proposed, [[
    { title: "Fix the login flake", prompt: "Make the login test pass reliably.", brief },
    { title: "Survey the docs", prompt: "List what the docs miss." },
  ]], "one without a whole brief is refused by the window on its own, not with the whole call");
});

test("suggestions that cannot be kept come back as an error in their own words, and the tool holds them to the window's limits", async () => {
  const bridge: CoordinationBridge = { ...fakeBridge(), propose: async () => { throw new Error('Not suggested "Docs": A coordinator hands every thread it starts a brief.'); } };
  const refused = await toolNamed(bridge, "propose_threads").handler({ threads: [{ title: "Docs", prompt: "Write them." }] }, {});
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), 'Not suggested "Docs": A coordinator hands every thread it starts a brief.');

  const input = z.object(coordinationTools(fakeBridge(), "coordinator").find((tool) => tool.name === "propose_threads")!.input);
  const item = { title: "Docs", prompt: "Write them." };
  assert.equal(input.safeParse({ threads: [item] }).success, true);
  assert.equal(input.safeParse({ threads: [] }).success, false);
  assert.equal(input.safeParse({ threads: Array.from({ length: 13 }, () => item) }).success, false, "at most 12 wait at once");
  assert.equal(input.safeParse({ threads: [{ ...item, title: "x".repeat(121) }] }).success, false);
  assert.equal(input.safeParse({ threads: [{ ...item, project: "x".repeat(4_097) }] }).success, false, "a project too long is refused on its own field");
  assert.equal(input.safeParse({ threads: [{ ...item, worktreeId: "x".repeat(257) }] }).success, false, "a worktree id too long is refused on its own field");
  assert.equal(input.safeParse({ threads: [{ ...item, computer: "x".repeat(257) }] }).success, false, "a computer too long is refused on its own field");
  assert.equal(input.safeParse({ threads: [{ ...item, project: "x".repeat(4_096), worktreeId: "x".repeat(256), computer: "x".repeat(256) }] }).success, true);
  assert.equal(input.safeParse({ threads: [{ prompt: "Write them." }] }).success, false, "every suggestion has a title");
  assert.equal(input.safeParse({ threads: [{ ...item, title: "  " }] }).success, false, "a blank title is refused on its own field");
  assert.equal(input.safeParse({ threads: [{ ...item, prompt: " \n" }] }).success, false, "a blank prompt is refused on its own field");
});
