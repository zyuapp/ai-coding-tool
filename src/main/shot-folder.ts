import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** How many pictures a run was given stay on disk, so a caller that has yet to open its file still has it. */
const MAX_KEPT = 20;

/** Where a host's pictures are kept: made on the first, bounded, and removed with the host. */
export function shotFolder(prefix: string) {
  let home: Promise<string> | null = null;
  let kept: string[] = [];
  return {
    async next(extension = "png"): Promise<string> {
      return path.join(await (home ??= mkdtemp(path.join(tmpdir(), prefix))), `${randomUUID()}.${extension}`);
    },
    /** Counts a picture just written and deletes the oldest past the limit. */
    async took(file: string) {
      kept.push(file);
      while (kept.length > MAX_KEPT) await unlink(kept.shift()!).catch(() => undefined);
    },
    discard() {
      const folder = home;
      home = null;
      kept = [];
      if (folder) void folder.then((directory) => rm(directory, { recursive: true, force: true })).catch(() => undefined);
    },
  };
}
