import assert from "node:assert/strict";
import { test } from "vitest";
import type { WorkspaceInput } from "../../src/application/workspace-reducer.ts";
import type { TaskStoreDelta } from "../../src/contracts/ipc.ts";
import { createConversationMessage } from "../../src/domain/conversation.ts";
import type { EffectHost } from "../../src/host/effect-host.ts";
import { sessionImportHost } from "../../src/host/session-import-effects.ts";

const agent = { engine: "claude", model: "opus", effort: "high", policy: "confirm", fastMode: false } as const;
const session = (id: string, updatedAt: number, folder = { root: "/work/shop" }) => ({ id, title: id, createdAt: 1, updatedAt, folder });

function host(overrides: object = {}) {
  const stored: TaskStoreDelta["tasks"] = [];
  const inputs: WorkspaceInput[] = [];
  const opened: string[] = [];
  const desktop = {
    savedSessions: async () => [session("known", 9), session("older", 1), session("broken", 2), session("newer", 3)],
    savedConversation: async (_engine: string, id: string) => {
      if (id === "broken") throw new Error("Unreadable");
      return [{ ...createConversationMessage("user", `Hello from ${id}`), at: 50 }];
    },
    registerProject: async (root: string) => { opened.push(root); return { id: "ws", root, kind: "project" }; },
    persistTaskStore: async (delta: TaskStoreDelta) => { stored.push(...delta.tasks); },
    ...overrides,
  };
  return { stored, inputs, opened, effects: { desktop, dispatch: async (input: WorkspaceInput) => { inputs.push(input); } } as unknown as EffectHost };
}

const brought = (inputs: WorkspaceInput[]) => inputs.flatMap((input) => input.type === "session-import.brought" ? [input] : []);

test("each new session is stored whole and handed over without its conversation", async () => {
  const { stored, inputs, opened, effects } = host();
  await sessionImportHost.effects["session-import.import"]({ type: "session-import.import", engine: "claude", known: ["known"], agent }, effects);

  assert.deepEqual(stored.map(({ task }) => task.continuation?.value), ["newer", "older"]);
  assert.equal(stored[0]!.messages[0]!.message.text, "Hello from newer");
  assert.deepEqual(opened, ["/work/shop"], "a folder is opened once");
  const batches = brought(inputs);
  const threads = batches.flatMap((batch) => batch.sessions.map(({ thread }) => thread));
  assert.deepEqual(threads.map(({ id, messages, historySummary, inheritedContinuation, rankedAt }) => ({ id, messages, stored: historySummary?.messageCount, inheritedContinuation, rankedAt })),
    stored.map(({ task, messages }) => ({ id: task.id, messages: [], stored: messages.length, inheritedContinuation: true, rankedAt: 50 })));
  assert.deepEqual(batches.flatMap((batch) => batch.failed), ["broken"]);
  assert.equal(inputs.at(-1)?.type, "session-import.done");
});

test("a store that stops taking threads ends the import with what is already in it handed over", async () => {
  let writes = 0;
  const { inputs, effects } = host({ persistTaskStore: async () => { if ((writes += 1) > 1) throw new Error("The disk is full."); } });
  await sessionImportHost.effects["session-import.import"]({ type: "session-import.import", engine: "claude", known: ["known"], agent }, effects);
  assert.deepEqual(brought(inputs).flatMap((batch) => batch.sessions.map(({ thread }) => thread.title)), ["newer"]);
  assert.deepEqual(inputs.at(-1), { type: "session-import.failed", engine: "claude", message: "The disk is full." });
});
