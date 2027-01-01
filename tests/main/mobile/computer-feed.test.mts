import assert from "node:assert/strict";
import { test } from "vitest";
import { createRemoteWorkspaceReplica } from "../../../src/application/remote-workspace.ts";
import { emptyWorkspaceState, type WorkspaceState } from "../../../src/application/workspace-state.ts";
import type { WorkspaceUpdate } from "../../../src/application/workspace-runtime.ts";
import { ComputerFeed, handedOver } from "../../../src/main/mobile/computer-feed.mts";
import { task } from "../../application/workspace-reducer-fixtures.mts";

const START = "A reply long enough to be worth naming by its length.";
const replying = (text: string): WorkspaceState => ({
  ...emptyWorkspaceState(), currentId: "open",
  threads: [task("open", { messages: [{ id: "reply", kind: "assistant", text, at: 1 }] })],
});

test("a line slower than a reply skips what it could not have shown, and an answer still finds all of it there", () => {
  let state = replying(START);
  const sent: WorkspaceUpdate[] = [];
  const feed = new ComputerFeed(() => ({ readyState: 1, OPEN: 1, ping: () => {} }), (update) => sent.push(update), () => state, 0);
  const near = createRemoteWorkspaceReplica();
  feed.start();
  for (let word = 0; word < 100; word += 1) { state = replying(`${START} ${"word ".repeat(word)}`); feed.offer(); }
  assert.ok(sent.length < 20, `${sent.length} updates were queued on a line that has taken none`);
  feed.flush();
  const shown = sent.map((update) => near(update)).at(-1);
  assert.ok(shown && shown !== "resync");
  assert.deepEqual(shown.threads[0]?.messages, state.threads[0]?.messages);
});

test("a computer from before text could grow is handed it whole", () => {
  const path = ["threads", 0, "messages", 0, "text"];
  const update = handedOver({ revision: 1, patches: [{ path, append: { at: START.length, text: " More" } }] }, () => replying(`${START} More`));
  assert.deepEqual(update, { revision: 1, patches: [{ path, value: `${START} More` }] });
});
