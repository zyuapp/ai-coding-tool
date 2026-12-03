import assert from "node:assert/strict";
import { test } from "vitest";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceInput } from "../../src/application/workspace-reducer/types.ts";
import { readViewPreferences, viewPreferences, writeViewPreferences } from "../../src/application/view-preferences.ts";
import { required, run, running, workspace } from "./workspace-reducer-fixtures.mts";

const appended: WorkspaceInput[] = [
  { type: "view.set-appended-skill", engine: "claude", name: "visualize", on: true },
  { type: "view.set-appended-skill", engine: "claude", name: "review-thread", on: true },
  { type: "view.set-appended-skill", engine: "codex", name: "slides", on: true },
];

test("a composer send carries the skills on for its own engine, beside its text", () => {
  const drafted = run(workspace(), [...appended, { type: "view.set-appended-skill", engine: "claude", name: "review-thread", on: false }, { type: "view.set-prompt", prompt: "Chart the latency" }]);
  const sending = reduce(drafted, { type: "task.send", attachments: [] });
  const started = reduce(sending.state, { type: "run.resolved", pendingId: Object.keys(sending.state.pendingRuns)[0]!, workspace: { id: "projectless", kind: "projectless", root: "/tmp" } });
  const start = required(started.effects.find((effect) => effect.type === "start-run"));

  assert.equal(start.type === "start-run" && start.command.prompt, "Chart the latency");
  assert.deepEqual(start.type === "start-run" && start.command.skills, ["visualize"]);
  assert.deepEqual(started.state.threads[0]!.messages.at(-1), { ...started.state.threads[0]!.messages.at(-1), text: "Chart the latency", skills: ["visualize"] });
});

test("a slash command, and a send that carries its own text, take no skills", () => {
  const slashed = run(workspace(), [...appended, { type: "view.set-prompt", prompt: "/review-thread sol" }]);
  const sending = reduce(slashed, { type: "task.send", attachments: [] });
  assert.equal(Object.values(sending.state.pendingRuns)[0]!.skills, undefined);

  const told = reduce(run(workspace(), appended), { type: "task.send", text: "Start on the parser" });
  assert.equal(Object.values(told.state.pendingRuns)[0]!.skills, undefined);
});

test("a queued message keeps its skills when it is steered into the run", () => {
  const queued = run(running(), [...appended, { type: "view.set-prompt", prompt: "Plot it too" }, { type: "task.send", attachments: [] }]);
  const [message] = queued.queuedMessages["task-a"]!;
  const steered = reduce(queued, { type: "task.steer-queued", messageId: message!.id });

  assert.deepEqual(steered.effects, [{ type: "send-run-command", command: { type: "steer", taskId: "task-a", runId: "run-a", messageId: message!.id, prompt: "Plot it too", skills: ["visualize", "review-thread"] } }]);
  const delivered = reduce(steered.state, { type: "run.event", event: { type: "queued.delivered", taskId: "task-a", runId: "run-a", sequence: 1, messageId: message!.id } });
  assert.deepEqual(required(delivered.state.threads[0]!.messages.at(-1)).skills, ["visualize", "review-thread"]);
});

test("each engine's skills outlast a restart", () => {
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) };
  writeViewPreferences(storage, viewPreferences(run(workspace(), appended)));
  assert.deepEqual(readViewPreferences(storage).appendedSkills, { claude: ["visualize", "review-thread"], codex: ["slides"] });
});
