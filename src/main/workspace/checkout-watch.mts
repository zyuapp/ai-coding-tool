import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ChangedFilesResult } from "../../contracts/ipc.js";
import { watchesFolderTrees } from "../platform-capabilities.js";

/** A checkout nobody has asked about for this long is no longer watched. */
const UNASKED_MS = 60_000;

/** A checkout under watch: what Git last said about it, dropped as soon as anything in it changes. */
type WatchedCheckout = {
  answer: { at: number; result: ChangedFilesResult } | null;
  /** How many changes have been seen, so a scan can tell whether one landed while it ran. */
  changes: number;
  watchers: FSWatcher[];
  expiry?: ReturnType<typeof setTimeout>;
};

const watched = new Map<string, Promise<WatchedCheckout | null>>();

/** Where a linked worktree keeps its HEAD and index, which is outside its own folder. */
async function linkedGitFolder(root: string) {
  const pointer = await readFile(path.join(root, ".git"), "utf8").catch(() => null);
  const folder = pointer?.match(/^gitdir: (.+)$/m)?.[1];
  return folder ? path.resolve(root, folder) : null;
}

function forget(root: string, checkout: WatchedCheckout) {
  clearTimeout(checkout.expiry);
  for (const watcher of checkout.watchers) watcher.close();
  watched.delete(root);
}

async function open(root: string): Promise<WatchedCheckout | null> {
  const linked = await linkedGitFolder(root);
  const checkout: WatchedCheckout = { answer: null, changes: 0, watchers: [] };
  const changed = () => { checkout.changes += 1; checkout.answer = null; };
  try {
    checkout.watchers.push(watch(root, { recursive: true, persistent: false }, changed));
    if (linked) checkout.watchers.push(watch(linked, { persistent: false }, changed));
    for (const watcher of checkout.watchers) watcher.on("error", () => forget(root, checkout));
    return checkout;
  } catch {
    forget(root, checkout);
    return null;
  }
}

/** The watch on a checkout, started when first asked for, or null where the platform cannot watch a whole tree. */
export async function watchCheckout(root: string): Promise<WatchedCheckout | null> {
  if (!watchesFolderTrees()) return null;
  let opening = watched.get(root);
  if (!opening) watched.set(root, opening = open(root));
  const checkout = await opening;
  if (!checkout) return null;
  clearTimeout(checkout.expiry);
  checkout.expiry = setTimeout(() => forget(root, checkout), UNASKED_MS);
  checkout.expiry.unref();
  return checkout;
}
