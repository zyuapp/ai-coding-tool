import type { WorkspaceInput } from "../../application/workspace-reducer.js";
import { ATTACHMENT_PART_LENGTH, type ComputerQuery } from "../../contracts/computers.js";
import type { WorkspaceCommandResult } from "../../contracts/workspace-result.js";
import { attachmentNameFor, attachmentType } from "../../domain/attachment-name.js";
import type { OutgoingAttachment } from "../../domain/conversation.js";

/** The parts on their way at once: few on a slow line, where a click would wait behind them, and never so many that other reads are refused. */
const FEWEST_PARTS = 2;
const MOST_PARTS = 6;
/** A part this much slower than the quickest is waiting behind the others. */
const CROWDED_MS = 60;
/** How much of what was sent from here is kept, so showing it again asks the other computer for nothing. */
const MAX_KEPT = 32 * 1024 * 1024;
/** An image sent ahead this long ago may have been swept there, since no message named it. */
const SENT_AHEAD_FOR_MS = 24 * 60 * 60_000;

const encoded = (source: string) => source.replace(/^data:[^,]*,/, "");

/**
 * Images on their way to one computer ahead of the messages they ride: each goes once, in parts small
 * enough to share the line, and its message then only names it. One that cannot go ahead goes whole
 * with its message, as it does to a computer that does not take parts.
 */
export function createAttachmentUploads(line: { takesParts: () => boolean; ask: (query: ComputerQuery) => Promise<unknown>; send: (inputs: WorkspaceInput[]) => Promise<WorkspaceCommandResult> }) {
  /** By the name each goes by there. Newest last. */
  const kept = new Map<string, string>();
  const sentAhead = new Map<string, { at: number; path: Promise<string> }>();
  /** One image at a time, so the first one sent is the first one there. */
  let queue: Promise<unknown> = Promise.resolve();
  let parts = FEWEST_PARTS;
  /** A new thread's send still waiting for its images, which goes before anything that could move that computer off the draft. */
  let first: Promise<unknown> | null = null;

  function keep(name: string, data: string) {
    kept.delete(name);
    kept.set(name, data);
    let held = 0;
    for (const image of kept.values()) held += image.length;
    for (const [oldest, image] of kept) {
      if (held <= MAX_KEPT || oldest === name) return;
      kept.delete(oldest);
      held -= image.length;
    }
  }

  function carry(name: string, data: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let at = 0;
      let going = 0;
      let quickest = Infinity;
      let failed = false;
      const next = () => {
        while (!failed && going < parts && at < data.length) {
          const asked = performance.now();
          const part = { kind: "attachment-part" as const, name, size: data.length, at, data: data.slice(at, at + ATTACHMENT_PART_LENGTH) };
          at += part.data.length;
          going += 1;
          line.ask(part).then((path) => {
            going -= 1;
            const took = performance.now() - asked;
            quickest = Math.min(quickest, took);
            parts = took < quickest + CROWDED_MS ? Math.min(MOST_PARTS, parts + 1) : Math.max(FEWEST_PARTS, parts - 1);
            if (typeof path === "string") resolve(path);
            else if (at >= data.length && !going) reject(new Error("The image did not arrive whole."));
            else next();
          }).catch((error: unknown) => { failed = true; reject(error instanceof Error ? error : new Error(String(error))); });
        }
      };
      next();
    });
  }

  function sendAhead(name: string, source: string): Promise<string> {
    const held = sentAhead.get(name);
    if (held && Date.now() - held.at < SENT_AHEAD_FOR_MS) return held.path;
    const path = queue.then(() => carry(name, encoded(source)));
    queue = path.catch(() => undefined);
    const going = { at: Date.now(), path };
    sentAhead.set(name, going);
    path.catch(() => { if (sentAhead.get(name) === going) sentAhead.delete(name); });
    return path;
  }

  async function placed(attachment: OutgoingAttachment): Promise<OutgoingAttachment> {
    const name = attachmentNameFor(attachment.id, attachment.source);
    if (!attachmentType(name)) return attachment;
    /** Parts can be sent twice, so one that failed, as when that computer restarts, is tried again before it goes whole. */
    return sendAhead(name, attachment.source).catch(() => sendAhead(name, attachment.source)).then((path) => ({ ...attachment, source: "", path }), () => attachment);
  }

  function prepare(attachments: readonly OutgoingAttachment[]) {
    for (const { id, source } of attachments) {
      const name = attachmentNameFor(id, source);
      if (!attachmentType(name) || !source) continue;
      keep(name, encoded(source));
      void sendAhead(name, source).catch(() => undefined);
    }
  }

  /** The inputs to send once their images are there, or null when there are none to wait for. */
  function placing(inputs: readonly WorkspaceInput[]): Promise<WorkspaceInput[]> | null {
    if (!line.takesParts() || !inputs.some((input) => input.type === "attachments.send" && input.attachments.length)) return null;
    for (const input of inputs) if (input.type === "attachments.send") for (const { id, source } of input.attachments) keep(attachmentNameFor(id, source), encoded(source));
    return Promise.all(inputs.map(async (input) => input.type === "attachments.send" ? { ...input, attachments: await Promise.all(input.attachments.map(placed)) } : input));
  }

  return {
    send(inputs: WorkspaceInput[]): Promise<WorkspaceCommandResult> {
      if (inputs.every((input) => input.type === "attachments.prepare")) {
        if (line.takesParts()) for (const input of inputs) prepare(input.attachments);
        return Promise.resolve({ ok: true });
      }
      const images = placing(inputs);
      if (!images) return first ? first.then(() => line.send(inputs)) : line.send(inputs);
      const ready = Promise.all([images, first]).then(([placed]) => placed);
      if (inputs.some((input) => input.type === "attachments.send" && input.taskId === undefined)) {
        const turn = ready.then(() => { if (first === turn) first = null; });
        first = turn;
      }
      return ready.then((placed) => line.send(placed));
    },
    /** An image sent from here needs no reading back. */
    query(query: ComputerQuery): Promise<unknown> {
      const held = query.kind === "attachment" ? kept.get(query.name) : undefined;
      return held === undefined ? line.ask(query) : Promise.resolve(held);
    },
  };
}
