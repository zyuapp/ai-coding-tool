import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { conversationOf, readClaudeSavedConversation, readClaudeSavedSessions } from "../../../src/main/claude/claude-saved-sessions.mts";

const AT = "2026-03-01T10:00:00.000Z";
const user = (uuid: string, parentUuid: string | null, content: unknown, fields = {}) => ({ type: "user", uuid, parentUuid, timestamp: AT, message: { role: "user", content }, ...fields });
const reply = (uuid: string, parentUuid: string, block: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({ type: "assistant", uuid, parentUuid, timestamp: AT, message: { id: `reply-${uuid}`, model: "claude-opus-5-6", content: [block], ...fields } });
const text = (value: string) => ({ type: "text", text: value });
const tool = (name: string, input = {}) => ({ type: "tool_use", id: name, name, input });
const result = (id: string) => [{ type: "tool_result", tool_use_id: id, content: "ok" }];

const told = async (rows: object[]) => (await conversationOf(rows)).map((message) => `${message.kind}: ${message.text}`);

test("a conversation is told on the branch it ended on, back past every compaction", async () => {
  assert.deepEqual(await told([
    user("u1", null, "Add a coupon"),
    reply("a1", "u1", text("Added.")),
    user("old", "a1", "Now remove it"),
    reply("old-reply", "old", text("Removed.")),
    user("u2", "a1", "Now test it"),
    reply("a2", "u2", text("Tested.")),
    { type: "system", subtype: "compact_boundary", uuid: "c", parentUuid: null, logicalParentUuid: "a2", timestamp: AT },
    user("s", "c", "This session is being continued", { isCompactSummary: true }),
    user("u3", "s", "Ship it"),
    reply("a3", "u3", text("Shipped.")),
    user("side", null, "A subagent's prompt", { isSidechain: true }),
  ]), ["user: Add a coupon", "assistant: Added.", "user: Now test it", "assistant: Tested.", "system: Context compacted.", "user: Ship it", "assistant: Shipped."]);
});

test("a parent the transcript never held falls back to the row before", async () => {
  assert.deepEqual(await told([user("u1", null, "One"), reply("a1", "u1", text("Two")), user("u2", "gone", "Three")]), ["user: One", "assistant: Two", "user: Three"]);
});

test("tools called side by side are all told, though only one leads on", async () => {
  const shared = { id: "one-reply" };
  assert.deepEqual(await told([
    user("u1", null, "Look around"),
    reply("a1", "u1", tool("Read"), shared),
    reply("a2", "a1", tool("Grep"), shared),
    user("r1", "a1", result("Read")),
    user("r2", "a2", result("Grep")),
    reply("a3", "r1", text("Found it.")),
  ]), ["user: Look around", "tool: Read", "tool: Grep", "assistant: Found it."]);
});

test("only what the user typed is said as theirs", async () => {
  const typed = async (content: unknown, fields = {}) => told([user("u", null, content, fields)]);
  assert.deepEqual(await typed("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the diff</command-args>"), ["user: /review the diff"]);
  assert.deepEqual(await typed([text("<system-reminder>Be brief</system-reminder>\nHello"), { type: "image", source: {} }]), ["user: Hello"]);
  assert.deepEqual(await typed("<bash-input>npm test</bash-input>"), ["user: ! npm test"]);
  assert.deepEqual(await typed([{ type: "image", source: {} }]), ["user: [Image]"]);
  for (const added of ["<command-name>/clear</command-name>", "<local-command-stdout>Done</local-command-stdout>", "<task-notification>x</task-notification>", "[Request interrupted by user]"]) assert.deepEqual(await typed(added), []);
  assert.deepEqual(await typed("Injected", { isMeta: true }), []);

  const queued = (fields: object) => told([{ type: "attachment", uuid: "q", parentUuid: null, timestamp: AT, attachment: { type: "queued_command", commandMode: "prompt", prompt: "Also this", ...fields } }, user("u", "q", "End")]);
  assert.deepEqual(await queued({}), ["user: Also this", "user: End"]);
  assert.deepEqual(await queued({ origin: { kind: "peer" } }), ["user: End"]);
});

test("the last words of each turn are its answer", async () => {
  const messages = await conversationOf([
    user("u1", null, "Go"), reply("a1", "u1", text("Looking.")), reply("a2", "a1", tool("Read")), reply("a3", "a2", text("Done.")),
    user("u2", "a3", "Again"), reply("a4", "u2", text("Done again.")),
  ]);
  assert.deepEqual(messages.filter((message) => message.answer).map((message) => message.text), ["Done.", "Done again."]);
});

test("the list leaves out sessions this app ran, and those it carried on", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-saved-"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  try {
    const folder = join(root, "projects", "-work-shop");
    await mkdir(folder, { recursive: true });
    const session = async (id: string, entrypoints: string[]) => {
      const rows = entrypoints.map((entrypoint, index) => ({ ...user(`${id}-${index}`, index ? `${id}-${index - 1}` : null, `Fix the cart\u2028now${" and more".repeat(index * 50_000)}`), sessionId: id, cwd: "/work/shop", entrypoint }));
      await writeFile(join(folder, `${id}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    };
    const [held, ours, carried] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
    await session(held, ["cli", "cli"]);
    await session(ours, ["aicodingtool", "aicodingtool"]);
    await session(carried, ["cli", "aicodingtool"]);

    const listed = await readClaudeSavedSessions();
    assert.deepEqual(listed.map(({ id, cwd }) => ({ id, cwd })), [{ id: held, cwd: "/work/shop" }]);
    assert.equal((await readClaudeSavedConversation(held)).length, 2);
    await assert.rejects(readClaudeSavedConversation("44444444-4444-4444-8444-444444444444"));
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});
