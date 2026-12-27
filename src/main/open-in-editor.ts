import { pathToFileURL } from "node:url";
import { shell } from "electron";
import { editorCandidates, editorLaunch, opensInBrowser, textHandlerLaunch, type Platform } from "../domain/editors.js";
import { launchProgram } from "./launch-program.js";

/** Narrowed once here: a platform the domain does not know simply offers nothing to try. */
const PLATFORM = process.platform as Platform;

/** The launcher that answered last time, so later clicks skip the ones that already missed. */
let resolved: string | null = null;

/** Opens a source file for reading, at its line where the editor it finds takes one. A web page opens in the browser. */
export async function openInEditor(file: string, line: number | null) {
  if (opensInBrowser(file, line)) {
    const opened = await shell.openExternal(pathToFileURL(file).href).then(() => true, () => false);
    if (opened) return;
  }

  if (resolved) {
    const known = editorLaunch(PLATFORM, resolved, file, line);
    if (known && (await launchProgram(known.command, known.args))) return;
    resolved = null;
  }

  for (const candidate of editorCandidates(PLATFORM, file, line)) {
    if (!(await launchProgram(candidate.command, candidate.args))) continue;
    resolved = candidate.command;
    return;
  }

  const handler = textHandlerLaunch(PLATFORM, file);
  if (handler && (await launchProgram(handler.command, handler.args))) return;

  const failure = await shell.openPath(file);
  if (!failure) return;
  shell.showItemInFolder(file);
}
