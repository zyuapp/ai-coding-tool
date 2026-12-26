import { applyMobilePatch, diffMobileView, leanPatch } from "../../application/mobile-projection.js";
import type { MobilePatch, MobileView } from "../../contracts/mobile.js";

/** How many of the views a phone was last sent are kept, any of which it may come back holding. */
const MAX_SHOWN = 8;
/** How much of a large answer travels at once, in characters: the first guess, and how far the line's own pace may move it. */
const FIRST_PART = 32 * 1024;
const SMALLEST_PART = 8 * 1024;
const LARGEST_PART = 512 * 1024;
/** On a line that answers this soon, a few views may be on their way at once, so a reply streams as smoothly as it is written. */
const QUICK_LINE_MS = 250;
const MAX_AWAITED = 4;
/** A phone's own upload holds back its answers, and what is on its screen waits no longer than this for one. */
const OVERDUE_MS = 5_000;
/** A part that arrived sooner than this could have been larger, and one that took longer held up what came after it. */
const QUICK_PART_MS = 1_500;
const SLOW_PART_MS = 3_000;

/** A view a phone was sent, and the first and last message numbers at which it is the one the phone holds. */
type Shown = { sequence: number; through: number; view: MobileView };

type Part = { requestId: string; text: string; last: boolean };

/** The socket under a line, which may be down. */
type PhoneWire = {
  open(): boolean;
  /** Whether the phone takes the thread list as the rows that moved. */
  lean(): boolean;
  /** Sends the view whole or as what moved, and answers with the number it was sent under. */
  view(update: { view: MobileView } | { patch: MobilePatch }): number;
  part(part: Part): void;
  /** Has the phone say when everything sent so far has reached it, and answers with the number that names it. */
  mark(): number;
};

/**
 * What one phone is sent, at the pace its line carries. A proxy between the two takes whatever it is
 * given at once, so only the phone says when a view has arrived, and the next one waits for that. It
 * is read then, so a slow line skips the views it could not have shown in time rather than falling
 * behind on them. A phone that comes back is measured against the view it still holds.
 */
export class PhoneLine {
  /** Newest last. */
  private shown: Shown[] = [];
  /** The view the phone keeps between launches. */
  private saved: Shown | null = null;
  /** Reads the view as it now stands. Null while the phone has the newest. */
  private newest: (() => MobileView) | null = null;
  private answers: { requestId: string; text: string }[] = [];
  /** The marks the phone is yet to answer, oldest first. */
  private awaited: { sequence: number; at: number; part: boolean }[] = [];
  /** How long the phone took to answer the last one. */
  private pace = Infinity;
  private partLength = FIRST_PART;
  private overdue: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly wire: PhoneWire) {}

  /** The view moved. It is read once the line can carry it. */
  offer(view: () => MobileView) {
    this.newest = view;
    this.next();
  }

  /** Sends the view now if it moved, for a message that must not arrive before what it describes. */
  flush() {
    if (this.show()) this.mark(false);
  }

  /** An answer too large to send whole, which would hold up everything after it. */
  answer(requestId: string, text: string) {
    this.answers.push({ requestId, text });
    this.next();
  }

  /** The phone has everything up to the mark numbered `sequence`. */
  arrived(sequence: number) {
    const answered = this.awaited.filter((mark) => mark.sequence <= sequence).at(-1);
    if (!answered) return;
    this.awaited = this.awaited.filter((mark) => mark.sequence > sequence);
    this.watch();
    this.pace = Date.now() - answered.at;
    if (answered.part && this.pace < QUICK_PART_MS) this.partLength = Math.min(LARGEST_PART, this.partLength * 2);
    if (answered.part && this.pace > SLOW_PART_MS) this.partLength = Math.max(SMALLEST_PART, this.partLength / 2);
    this.next();
  }

  /** The phone wrote down the view it held at `sequence`, which it may come back with much later. */
  keep(sequence: number) {
    this.saved = this.holding(sequence) ?? this.saved;
  }

  /**
   * Takes up with a phone whose newest message is `sequence`. False when what it held then is no
   * longer known. Reads it had waiting are dropped, since a phone gives up on those with its line.
   */
  resume(sequence: number): boolean {
    const held = this.holding(sequence);
    if (!held) return false;
    held.through = Infinity;
    this.shown = [held];
    if (this.saved && this.saved.sequence > sequence) this.saved = null;
    this.awaited = [];
    this.watch();
    this.pace = Infinity;
    this.answers = [];
    return true;
  }

  private holding(sequence: number): Shown | undefined {
    return [...this.shown, ...(this.saved ? [this.saved] : [])].find((shown) => shown.sequence <= sequence && sequence <= shown.through);
  }

  private next() {
    const free = !this.awaited.length || (this.pace < QUICK_LINE_MS && this.awaited.length < MAX_AWAITED);
    if (!free || !this.wire.open()) return;
    const moved = this.show();
    const part = this.sendPart();
    if (moved || part) this.mark(part);
  }

  private mark(part: boolean) {
    this.awaited.push({ sequence: this.wire.mark(), at: Date.now(), part });
    this.watch();
  }

  /** While an answer is awaited, the view still goes out now and then without it. */
  private watch() {
    if (this.overdue) clearTimeout(this.overdue);
    this.overdue = null;
    if (!this.awaited.length || !this.wire.open()) return;
    this.overdue = setTimeout(() => {
      if (this.show()) this.mark(false);
      else this.watch();
    }, OVERDUE_MS);
    this.overdue.unref?.();
  }

  private show(): boolean {
    if (!this.newest || !this.wire.open()) return false;
    const view = this.newest();
    this.newest = null;
    const held = this.shown.at(-1);
    if (!held) {
      this.shown.push({ sequence: this.wire.view({ view }), through: Infinity, view });
      return true;
    }
    const moved = diffMobileView(held.view, view);
    if (!moved) return false;
    const patch = this.wire.lean() ? leanPatch(held.view, moved) : moved;
    const sequence = this.wire.view({ patch });
    held.through = sequence - 1;
    /** What the patch built, which may leave out what moved too little to draw. */
    this.shown.push({ sequence, through: Infinity, view: applyMobilePatch(held.view, patch) ?? view });
    if (this.shown.length > MAX_SHOWN) this.shown.shift();
    return true;
  }

  private sendPart(): boolean {
    const answer = this.answers[0];
    if (!answer) return false;
    const end = wholeCharacters(answer.text, this.partLength);
    const last = end >= answer.text.length;
    this.wire.part({ requestId: answer.requestId, text: answer.text.slice(0, end), last });
    if (last) this.answers.shift();
    else answer.text = answer.text.slice(end);
    return true;
  }
}

/** Where to cut `text` at or just before `length`, so neither side is left half of a surrogate pair. */
function wholeCharacters(text: string, length: number): number {
  if (length >= text.length) return text.length;
  const next = text.charCodeAt(length);
  return next >= 0xdc00 && next <= 0xdfff ? length - 1 : length;
}

export { FIRST_PART as MOBILE_WHOLE_ANSWER };
