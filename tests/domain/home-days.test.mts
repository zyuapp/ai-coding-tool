import assert from "node:assert/strict";
import { test } from "vitest";
import type { ConversationMessage } from "../../src/domain/conversation.ts";
import { homeDays, homePage, shownDay } from "../../src/domain/home-days.ts";

const at = (day: number, hour = 0, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const TODAY = at(9);

function said(id: string, kind: "user" | "assistant" | "tool", time: number, answer?: true): ConversationMessage {
  return { id, kind, text: id, at: time, ...(answer ? { answer } : {}) } as ConversationMessage;
}

const shown = (messages: ConversationMessage[], day: number, busy = false) => {
  const page = homePage(messages, day, TODAY, busy);
  return { ids: page.messages.map((message) => message.id).join(" "), live: page.live };
};

const TALK = [
  said("ask-6", "user", at(6, 10)), said("answer-6", "assistant", at(6, 11), true),
  said("ask-8", "user", at(8, 23, 58)), said("work-8", "tool", at(8, 23, 59)), said("answer-9", "assistant", at(9, 0, 3), true),
  said("ask-9", "user", at(9, 8)), said("answer-9b", "assistant", at(9, 9), true),
];

test("each day shows what was said on it, and an answer that crossed midnight stands whole on both days", () => {
  assert.equal(shown(TALK, at(6)).ids, "ask-6 answer-6");
  assert.equal(shown(TALK, at(8)).ids, "ask-8 work-8 answer-9");
  assert.equal(shown(TALK, TODAY).ids, "ask-8 work-8 answer-9 ask-9 answer-9b");
  assert.equal(shown(TALK, at(7)).ids, "");
  assert.deepEqual(homeDays(TALK, TODAY), [TODAY, at(8), at(6)]);
  assert.deepEqual(homeDays([], TODAY), [TODAY]);
});

test("work still going stands on today however long ago it began, and leaves today once it is over", () => {
  const open = TALK.slice(0, 4);
  assert.deepEqual(shown(open, TODAY, true), { ids: "ask-8 work-8", live: true });
  assert.deepEqual(shown(open, at(8), true), { ids: "ask-8 work-8", live: true });
  assert.deepEqual(shown(open, at(6), true), { ids: "ask-6 answer-6", live: false }, "an earlier day never wears today's progress");
  assert.equal(shown(open, TODAY).ids, "");
  assert.deepEqual(shown(TALK.slice(0, 2), TODAY, true), { ids: "", live: true }, "work after an answer is a turn of its own");
});

test("a picked day holds until midnight", () => {
  const picked = { day: at(6), today: TODAY };
  assert.equal(shownDay(picked, TODAY), at(6));
  assert.equal(shownDay(picked, at(10)), at(10));
});
