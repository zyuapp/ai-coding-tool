import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** Entries looked at in any one folder, so a folder of a million files cannot hold a look up. */
const MAX_ENTRIES = 2_000;

/**
 * What tells a folder from every other on its disk, kept through a rename or a move. The time it was
 * made is part of it, since a disk gives a deleted folder's number away again. Null for what is not a folder.
 */
export async function folderIdentity(root: string): Promise<string | null> {
  const stats = await stat(root, { bigint: true }).catch(() => null);
  return stats?.isDirectory() ? `${stats.ino}:${stats.birthtimeNs}` : null;
}

async function entries(folder: string): Promise<string[]> {
  return (await readdir(folder).catch(() => [])).slice(0, MAX_ENTRIES).map((name) => path.join(folder, name));
}

/** The nearest folder above `root` that is still there, and the way down from it. */
async function standing(root: string): Promise<{ folder: string; below: string[] }> {
  const below: string[] = [];
  let folder = root;
  while (path.dirname(folder) !== folder) {
    below.unshift(path.basename(folder));
    folder = path.dirname(folder);
    if (await folderIdentity(folder)) break;
  }
  return { folder, below };
}

/**
 * Where the folder that was at `root` is now, looking where a rename leaves one: beside it, beside a
 * folder above it that was renamed, in the home folder, and where the other projects are. Only the
 * very same folder counts, so a copy, or a move onto another disk, is never guessed at.
 */
export async function movedFolder(root: string, identity: string, others: readonly string[]): Promise<string | null> {
  const same = async (candidate: string) => await folderIdentity(candidate) === identity ? realpath(candidate).catch(() => null) : null;
  const { folder, below: [, ...rest] } = await standing(root);
  const looked = new Set([folder, homedir(), ...others.map((other) => path.dirname(other))]);
  for (const place of looked) {
    const found = (await Promise.all((await entries(place)).flatMap((entry) => [same(entry), ...(place === folder && rest.length ? [same(path.join(entry, ...rest))] : [])]))).find((at) => at !== null);
    if (found) return found;
  }
  return null;
}
