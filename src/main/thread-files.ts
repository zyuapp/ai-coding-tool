import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FileContent } from "../contracts/file-port.js";
import { attachmentsDirectory } from "./attachment-store.js";
import { MAX_IMAGE_BYTES, readImageFile } from "./image-files.js";

const IMAGES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** How much of a long file is shown. */
const MAX_SHOWN_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8_000;
const MAX_NAME = 200;

/** A name a sent file is kept under: its own, less anything that would put it elsewhere or hide it. */
function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop()!.replace(/[\0-\x1f:]/g, "").replace(/^\.+/, "").trim();
  if (!base) return "file";
  const extension = path.extname(base).slice(0, 32);
  return base.length <= MAX_NAME ? base : `${base.slice(0, MAX_NAME - extension.length)}${extension}`;
}

/** Keeps a file sent from elsewhere in a folder of its own, so its name survives and nothing is overwritten. */
export async function saveSentFile(name: string, data: string): Promise<string> {
  const directory = path.join(attachmentsDirectory(), "files", randomUUID());
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, safeName(name));
  await writeFile(file, Buffer.from(data, "base64"));
  return file;
}

export async function readThreadFile(roots: string[], candidate: string, anywhere: boolean): Promise<FileContent> {
  const { isPathInside, openableFile } = await import("./path-policy.mjs");
  const file = await openableFile(roots, candidate);
  if (!anywhere) {
    const folders = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
    if (!folders.some((folder) => isPathInside(folder, file))) throw new Error("That file is outside this thread's folder.");
  }
  const contentType = IMAGES[path.extname(file).slice(1).toLowerCase()];
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    if (contentType && size > 0 && size <= MAX_IMAGE_BYTES) return { status: "image", path: file, data: (await readImageFile(file)).toString("base64"), contentType };
    const bytes = Buffer.alloc(Math.min(size, MAX_SHOWN_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const shown = bytes.subarray(0, bytesRead);
    if (shown.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { status: "binary", path: file, bytes: size };
    if (size <= MAX_SHOWN_BYTES) return { status: "text", path: file, text: shown.toString("utf8"), truncated: false };
    /** Cut at a line's end, so no character is split. */
    const end = shown.lastIndexOf(10);
    return { status: "text", path: file, text: shown.subarray(0, end > 0 ? end : shown.length).toString("utf8"), truncated: true };
  } finally {
    await handle.close();
  }
}
