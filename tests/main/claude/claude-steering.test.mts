import assert from "node:assert/strict";
import { test } from "vitest";
import { ClaudeAgentProvider } from "../../../src/main/claude/claude-agent-provider.mts";
import { input, liveQueryFactory, tick, type LiveQueryCapture } from "../../support/claude-session.mjs";

const liveCapture = (): LiveQueryCapture => ({ opens: 0, sent: [] });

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

test("a subagent's result waits its turn: read within the one going it adds none, and left over it adds one", async () => {
  const success = (result: string, queued_turn_count: number) => ({ type: "result", subtype: "success", is_error: false, result, queued_turn_count });
  for (const turns of [[success("read in passing", 0)], [success("before it was read", 1), success("read", 0)]]) {
    const steered = [{ messageId: "message-1", prompt: "the subagent found BANANA", waits: true as const }];
    const capture = liveCapture();
    const provider = new ClaudeAgentProvider({ queryFactory: liveQueryFactory(capture) });
    let ended = false;
    const run = provider.execute(input({ steering: { next: async () => steered.shift() ?? null } })).finally(() => { ended = true; });
    while (capture.sent.length < 2) await tick();
    for (const message of turns) {
      assert.equal(ended, false);
      capture.emit!(message);
      await tick();
    }
    assert.deepEqual(await run, { status: "succeeded" });
    provider.closeAll();
  }
});
