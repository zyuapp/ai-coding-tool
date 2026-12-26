import assert from "node:assert/strict";
import { test } from "vitest";
import { dockFor, emptyWorkspaceState, type WorkspaceState } from "../../src/application/workspace-state.ts";
import type { MobileSubagentRead } from "../../src/contracts/mobile-background.ts";
import type { MobileQuery } from "../../src/contracts/mobile.ts";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import type { Subagent } from "../../src/domain/run.ts";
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
    threads: [task("task-1", { projectId: "app", messages: [message("assistant", "See [the log](/var/log/app.log)."), message("user", "Read this", { files: [{ id: "f", name: "a.txt", path: "/kept/a.txt" }] })] })],
    projects: [{ id: "app", root: "/code/app", workspaceId: "ws-app" }],
  }, { readFile: async (...args) => { reads.push(args); return { status: "text", path: args[1], text: "", truncated: false }; } });
  for (const path of ["src/a.ts", "/var/log/app.log", "/kept/a.txt", "/etc/passwd", "/var/log/app", "/log/app.log"]) assert.equal((await ask({ kind: "file", taskId: "task-1", path })).ok, true);
  assert.deepEqual(reads, [
    [["/code/app"], "src/a.ts", false],
    [["/code/app"], "/var/log/app.log", true],
    [["/code/app"], "/kept/a.txt", true],
    [["/code/app"], "/etc/passwd", false],
    [["/code/app"], "/var/log/app", false],
    [["/code/app"], "/log/app.log", false],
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

test("a phone reads the end of a subagent's whole log, stored part first, and nothing again until it moves", async () => {
  const step = (id: string, text: string) => ({ id, kind: "text" as const, text, at: NOW });
  const subagent: Subagent = { id: "agent-1", description: "Look around", status: "working", startedAt: NOW, activity: [step("b", "two, whole"), step("c", "three")] };
  const subagents = { "task-1": [subagent] };
  const ask = asking({ threads: [task("task-1")], subagents }, { loadSubagentActivity: async () => [step("a", "one"), step("b", "two, whole")] });
  const read = async (rest: { limit?: number; seen?: string }) => {
    const answer = await ask({ kind: "subagent", taskId: "task-1", id: "agent-1", ...rest });
    assert.ok(answer.ok);
    return answer.result as MobileSubagentRead | null;
  };
  const whole = await read({});
  assert.deepEqual(whole?.steps.map((item) => item.text), ["one", "two, whole", "three"]);
  const end = await read({ limit: 2, seen: whole!.mark });
  assert.partialDeepStrictEqual(end, { omitted: 1, steps: [{ id: "b" }, { id: "c" }] });
  assert.equal(await read({ limit: 2, seen: end!.mark }), null);
  subagents["task-1"] = [{ ...subagent, status: "completed" }];
  assert.partialDeepStrictEqual(await read({ limit: 2, seen: end!.mark }), { status: "completed" });
});

test("a phone reads a shell only where a thread it can open has it, on the computer holding it", async () => {
  const shell = (id: string) => ({ ...dockFor({ docks: {} }, id), terminals: [{ id, title: "zsh", cwd: "/", taskId: null, status: "running" as const }] });
  const elsewhere: WorkspaceState = { ...emptyWorkspaceState(), threads: [task("led", { remoteLead: { threadId: "lead", title: "Lead", computer: "mac" } }), task("stranger")], docks: { led: shell("far"), stranger: shell("hidden") } };
  const reads: unknown[][] = [];
  const base = emptyWorkspaceState();
  const ask = asking({
    threads: [task("lead", { role: "coordinator" })], docks: { lead: shell("here"), draft: shell("drafted") },
    computers: { ...base.computers, paired: [{ id: "linux", name: "Linux", host: "linux", status: "connected", error: null, pairedAt: 1, state: elsewhere }] },
  }, { terminalPage: async (...args) => { reads.push(args); return null; } });
  for (const terminalId of ["here", "drafted", "far", "hidden", "gone"]) assert.equal((await ask({ kind: "terminal", terminalId })).ok, true);
  assert.deepEqual(reads, [["here", {}, undefined], ["far", {}, "linux"]]);
});
