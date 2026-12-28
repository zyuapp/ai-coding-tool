type LinuxDisplayServer = "x11" | "xwayland" | "wayland" | "none";

type DesktopCapability =
  | { status: "available"; display: "macos" | "windows" | LinuxDisplayServer }
  | { status: "unsupported"; message: string; display?: LinuxDisplayServer };

/** Manual update recovery follows each package shape without blurring the macOS instruction. */
export function manualUpdateRecovery(platform: NodeJS.Platform = process.platform) {
  if (platform === "darwin") return "Download the new version and replace the app in Applications.";
  if (platform === "linux") return "Download the new AppImage and replace the one you run.";
  return "Download the new version and replace the installed app.";
}

/** electron-updater can update Linux only when the running package is an AppImage. */
export function automaticUpdatesAvailable(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
) {
  return platform !== "linux" || Boolean(environment.APPIMAGE);
}

/** macOS keeps its traffic lights, set inside the sidebar's pane and level with the top bar; other desktops keep their native window controls. */
export function windowFrameOptions(platform: NodeJS.Platform = process.platform): { titleBarStyle?: "hiddenInset"; trafficLightPosition?: { x: number; y: number } } {
  return platform === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 21, y: 22 } } : {};
}

/** A framed desktop keeps the window's menu accelerators but never shows its menu strip, Alt included. */
export function hidesWindowMenuBar(platform: NodeJS.Platform = process.platform) {
  return platform !== "darwin";
}

/** macOS keeps the app running with no window, so the last window closing does not quit it. */
export function quitsWithLastWindow(platform: NodeJS.Platform = process.platform) {
  return platform !== "darwin";
}

/** macOS can keep a locked machine awake while work is ahead. */
export function keepsLockedMachineAwake(platform: NodeJS.Platform = process.platform) {
  return platform === "darwin";
}

/** The AppImage this process runs from, on Linux. */
export function runningAppImage(platform: NodeJS.Platform = process.platform, environment: NodeJS.ProcessEnv = process.env) {
  return platform === "linux" ? environment.APPIMAGE || undefined : undefined;
}

/** macOS reports changes anywhere under a folder through one watch; Linux needs one for every folder in it. */
export function watchesFolderTrees(platform: NodeJS.Platform = process.platform) {
  return platform === "darwin";
}

/** iOS simulators run only on macOS. */
export function simulatorSupported(platform: NodeJS.Platform = process.platform) {
  return platform === "darwin";
}

/** Who lets the app hear the microphone: macOS asks the user for each app, Windows has a setting for every desktop app at once, and Linux leaves it open. */
export function microphoneAccess(platform: NodeJS.Platform = process.platform): "asked" | "setting" | "open" {
  return platform === "darwin" ? "asked" : platform === "win32" ? "setting" : "open";
}

/** macOS brings the app forward for any window it shows, so a capture can be marked with a flash. */
export function flashesCapturedWindows(platform: NodeJS.Platform = process.platform) {
  return platform === "darwin";
}

/**
 * An interactive Linux shell may open /dev/tty while discovering its job-control state. Give that
 * short-lived probe a session of its own so a terminal-launched app cannot receive SIGTTIN with it.
 * Other platforms keep the exact child-process options they already used.
 */
export function loginShellSessionOptions(platform: NodeJS.Platform = process.platform): { detached?: true } {
  return platform === "linux" ? { detached: true } : {};
}

/**
 * Classifies the display connections inherited by this process. Capability checks may additionally
 * consult XDG_SESSION_TYPE when the desktop session itself changes whether an operation is safe.
 */
export function linuxDisplayServer(environment: NodeJS.ProcessEnv = process.env): LinuxDisplayServer {
  const wayland = Boolean(environment.WAYLAND_DISPLAY);
  const x11 = Boolean(environment.DISPLAY);
  if (wayland && x11) return "xwayland";
  if (wayland) return "wayland";
  if (x11) return "x11";
  return "none";
}

function platformName(platform: NodeJS.Platform) {
  return platform === "win32" ? "Windows" : platform;
}

export function computerUseCapability(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): DesktopCapability {
  if (platform === "darwin") return { status: "available", display: "macos" };
  if (platform === "win32") return { status: "available", display: "windows" };
  if (platform !== "linux") return { status: "unsupported", message: `Computer use is not supported on ${platformName(platform)} yet.` };
  const display = linuxDisplayServer(environment);
  if (display === "none") {
    return {
      status: "unsupported",
      display,
      message: "Computer use needs a graphical Linux session, but neither DISPLAY nor WAYLAND_DISPLAY is available.",
    };
  }
  if (display === "wayland" && environment.CUA_DRIVER_RS_ENABLE_WAYLAND !== "1") {
    return {
      status: "unsupported",
      display,
      message: "Native Wayland computer use is compositor-dependent and opt-in. Start AI Coding Tool with CUA_DRIVER_RS_ENABLE_WAYLAND=1, or use an X11/XWayland session.",
    };
  }
  return { status: "available", display };
}

/** Select by the compositor connection, so XWayland never sends native windows to X11 capture. */
export function linuxWindowCaptureBackend(environment: NodeJS.ProcessEnv = process.env): "hyprland" | "x11" | null {
  if (environment.WAYLAND_DISPLAY && environment.HYPRLAND_INSTANCE_SIGNATURE?.trim()) return "hyprland";
  const display = linuxDisplayServer(environment);
  const waylandSession = environment.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland" || display === "xwayland" || display === "wayland";
  return display === "x11" && !waylandSession ? "x11" : null;
}

export function windowCaptureCapability(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): DesktopCapability {
  if (platform === "darwin") return { status: "available", display: "macos" };
  if (platform !== "linux") return { status: "unsupported", message: `Window capture is not supported on ${platformName(platform)} yet.` };
  const display = linuxDisplayServer(environment);
  if (linuxWindowCaptureBackend(environment)) return { status: "available", display };
  if (display !== "none") {
    return {
      status: "unsupported",
      display,
      message: "Window capture is not available on this Wayland desktop yet. Supported Linux sessions are Hyprland and X11.",
    };
  }
  return {
    status: "unsupported",
    display,
    message: "Window capture needs a graphical Linux session, but neither DISPLAY nor WAYLAND_DISPLAY is available.",
  };
}
