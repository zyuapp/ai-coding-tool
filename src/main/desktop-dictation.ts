import { app, systemPreferences } from "electron";
import path from "node:path";
import { DictationHost, dictationHelper } from "./dictation-host.js";
import { microphoneAccess } from "./platform-capabilities.js";
import type { WindowCapability } from "./window-capability.js";

/** A source build can point at another model folder, to try the download without touching the shared one. */
const DEV_MODELS = "AIC_DICTATION_MODELS";

let host: DictationHost | null = null;

/** The window's dictation, which asks macOS for the microphone in the app's own name. Windows has one switch for all desktop apps, and Linux has neither. */
export function desktopDictation(): DictationHost {
  const models = app.isPackaged ? undefined : process.env[DEV_MODELS];
  return host ??= new DictationHost({
    ...(models ? { models } : {}),
    helper: dictationHelper(app.isPackaged ? path.join(process.resourcesPath, "native") : path.join(app.getAppPath(), "dist", "native"), app.isPackaged),
    microphone: async () => {
      const control = microphoneAccess();
      if (control === "open") return true;
      const access = systemPreferences.getMediaAccessStatus("microphone");
      if (control === "setting") return access !== "denied" && access !== "restricted";
      if (access === "granted") return true;
      if (access === "not-determined") return systemPreferences.askForMediaAccess("microphone");
      return false;
    },
  });
}

/** Stops the helper, if one was ever started. */
function stopDesktopDictation() {
  host?.stop();
}

export const dictationCapability: WindowCapability = {
  start: ({ send }) => {
    desktopDictation().onDictationLevel((level) => send("dictation:level", level));
    desktopDictation().warm();
  },
  stopAtQuit: stopDesktopDictation,
};
