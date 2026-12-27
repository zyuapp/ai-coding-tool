import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { appCandidates, externalApps, type AppCandidate, type ExternalApp } from "../domain/external-apps.js";
import type { InstalledApp } from "../contracts/ipc.js";
import type { Platform } from "../domain/editors.js";
import { bundleIcon } from "./bundle-icon.js";
import { launchProgram } from "./launch-program.js";
import { programPath } from "./program-path.js";

/** Narrowed once here: a platform the catalog does not know simply offers nothing to open. */
const PLATFORM = process.platform as Platform;

/** Long enough that opening the list twice costs one scan, short enough to see a new install. */
const SCAN_TTL_MS = 30_000;

let scan: { at: number; apps: Promise<InstalledApp[]> } | null = null;

/** Whether a candidate is on this machine, without starting anything. */
async function exists(candidate: AppCandidate) {
  if (candidate.probe) return readable(candidate.probe);
  return programPath(candidate.command) !== undefined;
}

async function readable(target: string) {
  return access(target, constants.F_OK).then(() => true, () => false);
}

/** The first place an application really is, which is also where its icon is read from. */
async function installed(entry: ExternalApp): Promise<InstalledApp | null> {
  for (const candidate of appCandidates(entry.id, PLATFORM, homedir(), "/")) {
    if (!(await exists(candidate))) continue;
    return { ...entry, icon: candidate.icon ? await bundleIcon(candidate.icon) : null };
  }
  return null;
}

/** Every application on this machine that can take a folder, in catalog order. */
export function listInstalledApps(): Promise<InstalledApp[]> {
  if (scan && Date.now() - scan.at < SCAN_TTL_MS) return scan.apps;
  const apps = Promise.all(externalApps(PLATFORM).map(installed))
    .then((results) => results.filter((entry): entry is InstalledApp => entry !== null))
    .catch((error) => {
      scan = null;
      throw error;
    });
  scan = { at: Date.now(), apps };
  return apps;
}

/** Opens a checkout in one application, trying each place it might be until one answers. */
export async function openFolderInApp(appId: string, folder: string) {
  const name = externalApps(PLATFORM).find((entry) => entry.id === appId)?.label;
  const candidates = appCandidates(appId, PLATFORM, homedir(), folder);
  if (!name || !candidates.length) throw new Error("AI Coding Tool does not know that application.");
  for (const candidate of candidates) {
    if (!(await exists(candidate))) continue;
    if (await launchProgram(candidate.command, candidate.args)) return;
  }
  throw new Error(`${name} is not installed on this machine.`);
}
