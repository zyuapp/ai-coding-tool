import assert from "node:assert/strict";
import { test } from "vitest";
import { mobileFind } from "../../src/application/mobile-find.js";
import type { ConversationMessage } from "../../src/domain/conversation.js";

function message(id: string, text: string): ConversationMessage {
  return { id, kind: "assistant", text, at: 1 };
}

test("a phone's search names each matching message once, newest first, by its place in the whole thread", () => {
  const found = mobileFind([message("a", "Parser first"), message("b", "nothing here"), message("c", `${"x".repeat(80)} parser, then the PARSER again`)], "parser");
  assert.deepEqual(found.found.map(({ index, matches }) => ({ index, matches })), [{ index: 2, matches: 2 }, { index: 0, matches: 1 }]);
  assert.equal(found.matches, 3);
  assert.match(found.found[0]!.excerpt, /^…x+ parser, then/);
});
