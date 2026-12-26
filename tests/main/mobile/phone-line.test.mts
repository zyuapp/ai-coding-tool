import assert from "node:assert/strict";
import { test } from "vitest";
import { applyMobilePatch } from "../../../src/application/mobile-projection.ts";
import { PhoneLine } from "../../../src/main/mobile/phone-line.mts";
import type { MobileView } from "../../../src/contracts/mobile.ts";

function named(name: string): MobileView {
  return { groups: [{ projectId: null, name, threads: [] }], activity: { priority: [], running: [], threads: [], snoozed: [] }, theme: { dark: "d", light: "l", mode: "dark" }, engines: {}, upkeep: [], dictation: false, usage: { engines: [], composer: null }, thread: null, draft: null, error: null };
}

/** A line and the phone at its end, which holds what it was sent and answers a mark only when told to. */
function line() {
  const phone = { sequence: 0, view: null as MobileView | null, sent: 0 };
  const marks: number[] = [];
  const held = new PhoneLine({
    open: () => true,
    lean: () => true,
    view: (update) => {
      phone.view = "view" in update ? update.view : applyMobilePatch(phone.view!, update.patch);
      phone.sent += 1;
      return ++phone.sequence;
    },
    part: () => { phone.sequence += 1; },
    mark: () => {
      marks.push(phone.sequence);
      return phone.sequence;
    },
  });
  return { phone, held, answer: () => held.arrived(marks.shift()!), name: () => phone.view?.groups[0]?.name };
}

test("a phone yet to say it has the last view is sent only the newest of those that followed", () => {
  const { phone, held, answer, name } = line();
  held.offer(() => named("first"));
  for (const next of ["second", "third", "fourth"]) held.offer(() => named(next));
  assert.equal(name(), "first");
  answer();
  assert.equal(name(), "fourth");
  assert.equal(phone.sent, 2);
});

test("a phone resumes from any view it may still hold, however long ago it wrote one down", () => {
  const { phone, held, answer, name } = line();
  held.offer(() => named("saved"));
  answer();
  held.keep(1);
  for (let moved = 2; moved <= 20; moved += 1) {
    held.offer(() => named(`moved ${moved}`));
    answer();
  }
  assert.equal(held.resume(5), false, "a view neither recent nor written down is not guessed at");

  assert.equal(held.resume(19), true, "its line dropped before the last view arrived");
  assert.equal(held.resume(1), true, "it was launched again from what it wrote down");
  phone.sequence = 1;
  phone.view = named("saved");
  held.offer(() => named("now"));
  assert.equal(name(), "now");
  assert.equal(phone.sequence, 2);
});
