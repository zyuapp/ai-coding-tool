import { MAX_ATTACHMENT_ENCODED_BYTES } from "../domain/conversation.js";
import { writeAttachment } from "./attachment-store.js";

/** How much of images still arriving is held, past which the one started longest ago is let go of. */
const MAX_HELD = 2 * MAX_ATTACHMENT_ENCODED_BYTES;
/** How many finished images are remembered, so a part carried twice is answered as it was the first time. */
const MAX_REMEMBERED = 200;

type Arriving = { size: number; received: number; parts: Map<number, string> };

const arriving = new Map<string, Arriving>();
const written = new Map<string, Promise<string>>();

function trim() {
  let held = 0;
  for (const { received } of arriving.values()) held += received;
  for (const [name, { received }] of arriving) {
    if (held <= MAX_HELD) return;
    arriving.delete(name);
    held -= received;
  }
}

/**
 * Takes one part of an image another computer sends ahead of its message, and answers with the
 * image's path once all of it is here. Parts arrive in any order, and again after a dropped line.
 */
export async function takeAttachmentPart({ name, size, at, data }: { name: string; size: number; at: number; data: string }): Promise<string | null> {
  const done = written.get(name);
  if (done) return done;
  let image = arriving.get(name);
  if (image?.size !== size) arriving.set(name, image = { size, received: 0, parts: new Map() });
  if (at + data.length > size) throw new Error("That part is not of this image.");
  if (!image.parts.has(at)) {
    image.parts.set(at, data);
    image.received += data.length;
  }
  if (image.received < size) {
    trim();
    return null;
  }
  arriving.delete(name);
  const whole = [...image.parts].sort(([left], [right]) => left - right).map(([, part]) => part).join("");
  const saving = writeAttachment(whole, null, name);
  written.set(name, saving);
  saving.catch(() => written.delete(name));
  for (const oldest of written.keys()) {
    if (written.size <= MAX_REMEMBERED) break;
    written.delete(oldest);
  }
  return saving;
}
