import { randomUUID } from "node:crypto";
import { link, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** Which file each name was last linked to, kept in the private home. */
const RECORD = ".aicodingtool-shared-files.json";

/** Windows numbers files past what a double holds exactly, so an id is only ever compared as text. */
async function fileId(file: string): Promise<string | null> {
  const found = await stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return found ? `${found.dev}:${found.ino}` : null;
}

/** Puts a hard link to `file` at `destination`, over whatever is there, in one step. */
async function linkOver(file: string, destination: string) {
  const staged = `${destination}.${randomUUID()}.tmp`;
  try {
    await link(file, staged);
    await rename(staged, destination);
  } finally {
    await rm(staged, { force: true });
  }
}

/**
 * Keeps one settings file the same in both homes and returns its id, or null when neither has it.
 * A program that saves by replacing the file breaks the link, so each launch works out which side
 * moved on: the side that is no longer the file last linked. The user's own home wins when both
 * did, and the other copy is set aside rather than lost.
 */
async function shareFile(source: string, destination: string, linked: string | undefined): Promise<string | null> {
  const [theirs, ours] = await Promise.all([fileId(source), fileId(destination)]);
  if (theirs === ours) return theirs;
  if (ours === null) await link(source, destination);
  else if (theirs === null) {
    if (ours === linked) await rm(destination, { force: true });
    else await link(destination, source);
  } else if (theirs === linked) await linkOver(destination, source);
  else {
    if (ours !== linked) await rename(destination, `${destination}.before-sharing-${randomUUID()}`);
    await linkOver(source, destination);
  }
  return fileId(source);
}

/**
 * Shares settings files by hard link, for Windows, where a symbolic link to a file needs rights most
 * accounts do not have.
 */
export async function shareFiles(source: string, destination: string, names: readonly string[]) {
  const file = path.join(destination, RECORD);
  const saved = await readFile(file, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>).catch(() => ({} as Record<string, unknown>));
  const record: Record<string, string> = {};
  for (const name of names) {
    const linked = saved[name];
    const id = await shareFile(path.join(source, name), path.join(destination, name), typeof linked === "string" ? linked : undefined);
    if (id) record[name] = id;
  }
  await writeFile(file, JSON.stringify(record), { mode: 0o600 });
}
