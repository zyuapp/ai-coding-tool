import type { MobileFind, MobileFound } from "../contracts/mobile-panels.js";
import type { ConversationMessage } from "../domain/conversation.js";
import { MAX_FIND_HITS, memoizedFindHits } from "../domain/find.js";

/** How much of a message is quoted on each side of its first match. */
const BEFORE = 32;
const AFTER = 160;

/** The messages the desktop's find would step through, one row each, newest first. */
export function mobileFind(messages: ConversationMessage[], text: string): MobileFind {
  const hits = memoizedFindHits(messages, text);
  const places = new Map(messages.map((message, index) => [message.id, index]));
  const found = new Map<string, MobileFound>();
  for (const { messageId, field, start } of hits) {
    const held = found.get(messageId);
    if (held) {
      held.matches += 1;
      continue;
    }
    const index = places.get(messageId)!;
    const message = messages[index]!;
    found.set(messageId, { index, at: message.at, kind: message.kind, excerpt: excerpt(message[field] ?? "", start), matches: 1 });
  }
  return { found: [...found.values()].reverse(), matches: hits.length, capped: hits.length === MAX_FIND_HITS };
}

function excerpt(text: string, start: number): string {
  const from = Math.max(0, start - BEFORE);
  const words = text.slice(from, start + AFTER).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${words}${start + AFTER < text.length ? "…" : ""}`;
}
