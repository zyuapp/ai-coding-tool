import assert from "node:assert/strict";
import { test } from "vitest";
import { emptyWorkspaceState, type WorkspaceState } from "../../src/application/workspace-state.ts";
import type { MobileQuery } from "../../src/contracts/mobile.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import { rankedThread } from "../../src/domain/thread-storage.ts";
import type { Thread } from "../../src/domain/thread.ts";
import { answerMobileRequest, noPhoneViews, type MobileBridgeHost } from "../../src/host/mobile-bridge.ts";

const NOW = 1_800_000_000_000;

function task(id: string, overrides: Partial<Thread> = {}): Thread {
  return rankedThread({ id, title: id, engine: "claude", executionPolicy: "confirm", messages: [], continuationStatus: "none", lastChangeSnapshot: { files: [], capturedAt: NOW }, createdAt: NOW, updatedAt: NOW, ...overrides });
}

function message(kind: ConversationMessage["kind"], text: string, rest: Partial<ConversationMessage> = {}): ConversationMessage {
  return { id: `${kind}-${text}`, kind, text, at: NOW, ...rest };
}

/** Asks a phone's queries of a state, on a machine that answers only the reads given. */
function asking(overrides: Partial<WorkspaceState>, read: Partial<NonNullable<MobileBridgeHost["read"]>>) {
  const state: WorkspaceState = { ...emptyWorkspaceState(), ...overrides };
  const host: MobileBridgeHost = { state: () => state, phones: noPhoneViews(), refresh: () => {}, dispatch: () => assert.fail("a query runs no command"), execute: () => assert.fail("a query runs no command"), read: read as NonNullable<MobileBridgeHost["read"]> };
  return (query: MobileQuery) => answerMobileRequest(host, { type: "mobile.request", requestId: "q", sessionId: "s", op: "query", query });
}

test("a phone reads a file outside the thread's folders only when a message of the thread names it", async () => {
  const reads: unknown[][] = [];
  const ask = asking({
    threads: [task("task-1", { projectId: "app", messages: [message("assistant", "See [the log](/var/log/app.log)"), message("user", "Read this", { files: [{ id: "f", name: "a.txt", path: "/kept/a.txt" }] })] })],
    projects: [{ id: "app", root: "/code/app", workspaceId: "ws-app" }],
  }, { readFile: async (...args) => { reads.push(args); return { status: "text", path: args[1], text: "", truncated: false }; } });
  for (const path of ["src/a.ts", "/var/log/app.log", "/kept/a.txt", "/etc/passwd"]) assert.equal((await ask({ kind: "file", taskId: "task-1", path })).ok, true);
  assert.deepEqual(reads, [
    [["/code/app"], "src/a.ts", false],
    [["/code/app"], "/var/log/app.log", true],
    [["/code/app"], "/kept/a.txt", true],
    [["/code/app"], "/etc/passwd", false],
  ]);
});

test("a phone reads a sent image and a tool's whole input by where they sit in the thread", async () => {
  const reads: unknown[][] = [];
  const ask = asking({
    threads: [task("task-1", { messages: [message("user", "Look", { attachments: ["/kept/shot.png"] }), message("tool", "Bash", { detail: "{\"command\":\"ls\"}" })] })],
  }, { readSentImage: async (...args) => { reads.push(args); return { data: "AA==", contentType: "image/png" }; } });
  assert.equal((await ask({ kind: "attachment", taskId: "task-1", messageId: "user-Look", index: 0, preview: true })).ok, true);
  assert.equal((await ask({ kind: "attachment", taskId: "task-1", messageId: "user-Look", index: 1 })).ok, false);
  assert.deepEqual(reads, [["/kept/shot.png", true, "task-1"]]);
  assert.deepEqual(await ask({ kind: "tool-input", taskId: "task-1", index: 1, at: NOW }), { type: "mobile.response", requestId: "q", ok: true, result: { text: "{\"command\":\"ls\"}" } });
  assert.equal((await ask({ kind: "tool-input", taskId: "task-1", index: 0, at: NOW })).ok, false, "a message that is no tool call");
});
