import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** How many pictures a run was given stay on disk, so a caller that has yet to open its file still has it. */
const MAX_KEPT = 20;
/** A passing picture is read as soon as it is taken, by at most a few phones at once. */
const MAX_PASSING = 4;

/** Where a host's pictures are kept: made on the first, bounded, and removed with the host. */
export function shotFolder(prefix: string) {
  let home: Promise<string> | null = null;
  let kept: string[] = [];
  let passed: string[] = [];
  return {
    async next(): Promise<string> {
      return path.join(await (home ??= mkdtemp(path.join(tmpdir(), prefix))), `${randomUUID()}.png`);
    },
    /** Counts a picture just written and deletes the oldest past the limit. Passing ones never push out those a run was given. */
    async took(file: string, passing = false) {
      const files = passing ? passed : kept;
      files.push(file);
      while (files.length > (passing ? MAX_PASSING : MAX_KEPT)) await unlink(files.shift()!).catch(() => undefined);
    },
    discard() {
      const folder = home;
      home = null;
      kept = [];
      passed = [];
      if (folder) void folder.then((directory) => rm(directory, { recursive: true, force: true })).catch(() => undefined);
    },
  };
}
