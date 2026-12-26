/** The computer's own settings as a phone reads and changes them: each field names the command that sets it. */
import type { EngineModel } from "../domain/agent-engine.js";
import type { DictationModel } from "../domain/dictation.js";
import type { Count } from "./mobile.js";

export type MobileSettings = {
  /** `view.set-notifications`. */
  notifications: boolean;
  /** `view.set-memory-protection`. */
  memoryProtection: boolean;
  /** `view.set-idle-compaction`. */
  idleCompaction: boolean;
  /** `view.set-chrome-browser`. */
  chromeBrowser: boolean;
  /** `view.set-computer-use`. */
  computerUse: boolean;
  /** `view.set-browser-tools`. */
  browserTools: boolean;
  /** The sites a run opens without asking, which `browser.forget-origin` takes back one by one. */
  origins: string[];
  /** The theme family in effect, set with `view.set-theme-family`. */
  family: string;
  themes: MobileThemeFamily[];
  /** The families and sizes, in px, the computer's window sets type in. A font installed there is among the choices only while chosen. */
  uiFont: string;
  uiFonts: MobileFont[];
  monoFont: string;
  monoFonts: MobileFont[];
  readingSize: Count;
  terminalSize: Count;
  dictation: MobileDictation;
  /** Where rereading the engines' own settings stands. */
  reload: "idle" | "reloading" | "pending" | "reloaded" | "failed";
  /** The models pinned to Favorites. */
  favorites: EngineModel[];
  projects: MobileProject[];
};

/** A family by the ids of its dark and light faces. */
export type MobileThemeFamily = { family: string; dark: string; light: string };
export type MobileFont = { id: string; label: string };

/** The speech model. `progress` is how much of it has downloaded, in hundredths, absent while it is prepared. */
export type MobileDictation = { model: DictationModel; message?: string; progress?: Count };

/** A folder threads start in. `called` is the name the user gave it, absent on one that goes by its folder's. */
export type MobileProject = { id: string; name: string; called?: string; root: string; threads: Count };

/** What a query of kind "worktrees" answers: every checkout the app keeps on this computer. */
export type MobileWorktrees = {
  loading: boolean;
  error?: string;
  /** How the last deletion went, and how to recover what it saved. */
  notice?: string;
  worktrees: MobileManagedWorktree[];
};

export type MobileManagedWorktree = {
  /** Names it to `worktree.delete`. */
  id: string;
  root: string;
  title: string;
  /** Its folder's name. */
  name: string;
  project: string;
  branch?: string;
  threads: MobileWorktreeThread[];
  /** Whether the folder is still there. One that is gone can only be forgotten. */
  available: boolean;
  /** Whether Git can still save what the folder holds. */
  repository: boolean;
  safety: MobileWorktreeSafety;
  /** Whether `worktree.delete-safe` takes it. */
  safe: boolean;
  busy: boolean;
  deleting: boolean;
};

export type MobileWorktreeThread = { id: string; title: string; archived: boolean };

/** What deleting would cost, in a word or two, then in full. */
export type MobileWorktreeSafety = { tone: "safe" | "warning" | "busy" | "unknown"; label: string; detail: string };
