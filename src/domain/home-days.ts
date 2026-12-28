/** Home's one long conversation, read a day at a time. Days follow this computer's clock, and nothing here changes what is stored. */
import type { ConversationMessage } from "./conversation.js";
import { dayStart } from "./recency.js";

/** An earlier day of Home being read, and the day it was picked on, since passing midnight lands on the new today. Both are when the day began. */
export type HomeDay = { day: number; today: number };

/** When the day after `day` begins, which a clock change can put 23 or 25 hours on. */
export function dayAfter(day: number): number {
  const date = new Date(day);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/** The earlier day `at` falls on, as the reader picks it, or null for today. */
export function homeDayAt(at: number, now: number): HomeDay | null {
  const day = dayStart(at);
  const today = dayStart(now);
  return day < today ? { day, today } : null;
}

/** The day on screen: the one picked, unless midnight has passed since. */
export function shownDay(picked: HomeDay | null, today: number): number {
  return picked?.today === today ? picked.day : today;
}

/** Today, then each earlier day something was said on, newest first. */
export function homeDays(messages: readonly ConversationMessage[], today: number): number[] {
  const days = new Set([today]);
  let day = 0;
  let next = 0;
  for (const { at } of messages) {
    if (at >= day && at < next) continue;
    day = dayStart(at);
    next = dayAfter(day);
    if (day < today) days.add(day);
  }
  return [...days].sort((left, right) => right - left);
}

export type HomePage = {
  messages: ConversationMessage[];
  /** What Home started or saved from `from` until `until` stands among these messages. */
  from: number;
  until: number;
  /** Whether what Home is doing now belongs on this page. */
  live: boolean;
};

/** A question opens an exchange, and so does work Home takes up by itself after an answer. */
function opensExchange(messages: readonly ConversationMessage[], index: number): boolean {
  return messages[index]!.kind === "user" || messages[index - 1]?.answer === true;
}

/**
 * What one day shows. An exchange is never cut: one that crosses midnight stands whole on each day it
 * touches, and the one still open while Home is `busy` stands on today however long ago it began.
 */
export function homePage(messages: ConversationMessage[], day: number, today: number, busy: boolean): HomePage {
  const earlier = day < today;
  const next = earlier ? dayAfter(day) : Infinity;
  const open = busy && messages.at(-1)?.answer !== true;
  let first = -1;
  let last = -1;
  for (let start = 0, end = 1; end <= messages.length; end += 1) {
    if (end < messages.length && !opensExchange(messages, end)) continue;
    const said = messages[start]!.at < next && messages[end - 1]!.at >= day;
    if (said || (!earlier && open && end === messages.length)) {
      if (first < 0) first = start;
      last = end;
    }
    start = end;
  }
  const shown = first < 0 ? [] : first === 0 && last === messages.length ? messages : messages.slice(first, last);
  return {
    messages: shown,
    from: Math.min(day, shown[0]?.at ?? day),
    until: earlier ? Math.max(next, (shown.at(-1)?.at ?? 0) + 1) : Infinity,
    live: earlier ? open && last === messages.length : busy,
  };
}
