import { randomUUID } from "node:crypto";
import { mkdir, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { attachmentName } from "../application/attachments.js";
import { attachmentType } from "../domain/attachment-name.js";
import { isScreenshotContext, type ScreenshotContext } from "../domain/screenshot-context.js";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_ENCODED_BYTES } from "../domain/conversation.js";

let directory: string | null = null;

/** Where this host keeps attachments, named once by whoever knows the app's data folder. */
export function useAttachmentsDirectory(userData: string) {
  directory = path.join(userData, "attachments");
}

export function attachmentsDirectory() {
  if (!directory) throw new Error("The attachments directory has not been set.");
  return directory;
}

export function isSavedAttachmentName(name: string) {
  return attachmentType(name) !== null;
}

/** Reads only a saved name, never an arbitrary path supplied by another computer. */
export async function readSavedAttachment(name: string): Promise<string> {
  if (!isSavedAttachmentName(name)) throw new Error("Invalid attachment name.");
  const handle = await open(path.join(attachmentsDirectory(), name), "r");
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size === 0 || metadata.size > MAX_ATTACHMENT_BYTES) throw new Error("Attachment is empty or too large.");
    return (await handle.readFile()).toString("base64");
  } finally {
    await handle.close();
  }
}

/** A renderer may only name files this app wrote into the attachments directory; anything else is null. */
export function savedAttachmentPath(file: string) {
  const name = attachmentName(file);
  if (!isSavedAttachmentName(name)) return null;
  const saved = path.join(attachmentsDirectory(), name);
  return path.resolve(file) === saved ? saved : null;
}

/** Puts base64 PNG or JPEG bytes in the attachments directory under a name of this app's own making, which says which they are, or the one the computer that sent them gave. */
export async function writeAttachment(data: string, context?: ScreenshotContext | null, name?: string) {
  if (data.length === 0 || data.length > MAX_ATTACHMENT_ENCODED_BYTES) throw new Error("Attachment is empty or too large.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Attachment payload is not base64.");
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error("Attachment is empty or too large.");
  if (name !== undefined && !isSavedAttachmentName(name)) throw new Error("Invalid attachment name.");
  const directory = attachmentsDirectory();
  await mkdir(directory, { recursive: true });
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const file = path.join(directory, name ?? `${randomUUID()}.${jpeg ? "jpg" : "png"}`);
  /** A given name is that image's alone, so one already kept under it is never written over. */
  await writeFile(file, bytes, { flag: name === undefined ? "w" : "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  // Context is optional: a sidecar storage failure must not discard a successful screenshot.
  if (context) await writeFile(`${file}.context.json`, JSON.stringify(context)).catch(() => undefined);
  return file;
}

/** Immutable context follows the image's path across drafts, history, and app restarts. */
export async function readAttachmentContext(file: string): Promise<ScreenshotContext | null> {
  const saved = savedAttachmentPath(file);
  if (!saved) return null;
  try {
    const handle = await open(`${saved}.context.json`, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size === 0 || metadata.size > 128_000) return null;
      const bytes = Buffer.alloc(metadata.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      return isScreenshotContext(value) ? value : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
