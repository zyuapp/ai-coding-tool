import type { MobileSettings, MobileWorktrees } from "../contracts/mobile-settings.js";
import { projectName } from "../domain/project.js";
import { THEMES, themeFamilies, themeOrDefault } from "../domain/theme.js";
import { MONO_FONTS, monoFontOrDefault, UI_FONTS, uiFontOrDefault } from "../domain/typography.js";
import { ownProjectRows } from "./project-settings.js";
import { threadActivity } from "./thread-activity.js";
import type { WorkspaceState } from "./workspace-state.js";
import { worktreeSafety, worktreeSettingsViews } from "./worktree-settings.js";

const FAMILIES = themeFamilies().map((family) => {
  const face = (variant: "dark" | "light") => THEMES.find((theme) => theme.family === family && theme.variant === variant)?.id ?? "";
  return { family, dark: face("dark"), light: face("light") };
});

export function projectMobileSettings(state: WorkspaceState): MobileSettings {
  const { dictation } = state;
  const ui = uiFontOrDefault(state.uiFont);
  const mono = monoFontOrDefault(state.monoFont);
  const withChosen = (fonts: typeof UI_FONTS, chosen: typeof ui) => fonts.some((font) => font.id === chosen.id) ? fonts : [...fonts, chosen];
  return {
    notifications: state.notifications,
    memoryProtection: state.memoryProtection,
    idleCompaction: state.idleCompaction,
    chromeBrowser: state.chromeBrowser,
    computerUse: state.computerUse,
    browserTools: state.browserTools,
    origins: state.browserOrigins,
    family: themeOrDefault(state.theme).family,
    themes: FAMILIES,
    uiFont: ui.id, uiFonts: withChosen(UI_FONTS, ui),
    monoFont: mono.id, monoFonts: withChosen(MONO_FONTS, mono),
    readingSize: Math.round(state.readingSize),
    terminalSize: Math.round(state.terminalSize),
    dictation: {
      model: dictation.model,
      ...(dictation.message ? { message: dictation.message } : {}),
      ...(dictation.progress === null ? {} : { progress: Math.round(dictation.progress * 100) }),
    },
    reload: state.agentSettingsReload,
    favorites: state.favoriteModels,
    projects: ownProjectRows(state).map(({ project, threads }) => ({
      id: project.id, name: projectName(project), ...(project.name ? { called: project.name } : {}), root: project.root, threads,
    })),
  };
}

/** The checkouts Settings › Worktrees lists, as last read by `worktree.refresh`. */
export function mobileWorktrees(state: WorkspaceState): MobileWorktrees {
  const views = worktreeSettingsViews(state, threadActivity(state).working);
  return {
    loading: state.worktreeManagementLoading || views === null,
    ...(state.worktreeManagementError ? { error: state.worktreeManagementError } : {}),
    ...(state.worktreeManagementNotice ? { notice: state.worktreeManagementNotice } : {}),
    worktrees: (views ?? []).map((view) => ({
      id: view.id, root: view.root, title: view.title, name: view.name, project: view.project,
      ...(view.branch ? { branch: view.branch } : {}),
      threads: view.threads, available: view.available, repository: view.repository !== null,
      safety: worktreeSafety(view), safe: view.safe, busy: view.busy, deleting: view.deleting,
    })),
  };
}
