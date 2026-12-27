import { app, shell, systemPreferences } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { EmbeddedCuaDriverHost, EmbeddedDriverConnection } from "@trycua/cua-driver" with { "resolution-mode": "import" };
import type { ComputerUsePermission, ComputerUsePermissions, ComputerUseRunConfig, ComputerUseRuntime } from "../contracts/ipc.js";
import { computerUseCapability } from "./platform-capabilities.js";

const bundleId = "com.zyuapp.aicodingtool";
let host: EmbeddedCuaDriverHost | null = null;
let acceptingRuns = true;

function packagedModule(file: string) {
  return pathToFileURL(path.join(process.resourcesPath, "cua-sdk", "node_modules", "@trycua", "cua-driver", "dist", file)).href;
}

async function cuaDriver() {
  return app.isPackaged
    ? import(packagedModule("index.js")) as Promise<typeof import("@trycua/cua-driver", { with: { "resolution-mode": "import" } })>
    : import("@trycua/cua-driver");
}

async function cuaElectron() {
  return app.isPackaged
    ? import(packagedModule("electron.js")) as Promise<typeof import("@trycua/cua-driver/electron", { with: { "resolution-mode": "import" } })>
    : import("@trycua/cua-driver/electron");
}

async function probeScreenRecordingRegistration() {
  const { CuaDriver } = await cuaDriver();
  /** The grant must land on this app, not on a CuaDriver.app daemon that create() would otherwise prefer on macOS. */
  const driver = CuaDriver.create({ embedded: true, claudeCodeCompatibility: false }) as ReturnType<typeof CuaDriver.create> & { uniffiDestroy(): void };
  try {
    await driver.getDesktopState({});
  } finally {
    try {
      await driver.shutdown();
    } finally {
      driver.uniffiDestroy();
    }
  }
}

function binaryPath() {
  const file = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  return app.isPackaged
    ? path.join(process.resourcesPath, file)
    : path.join(app.getAppPath(), "vendor", "cua-driver", file);
}

/** What each desktop allows, and how a driver that fails to start on it is reported. */
const DESKTOPS = {
  x11: { session: "this X11 session", status: "available", message: "Computer use is ready for this X11 session." },
  xwayland: { session: "this Wayland/XWayland session", status: "limited", message: "X11 and XWayland apps are available. Native Wayland apps depend on the compositor and may not be reachable." },
  wayland: { session: "this Wayland compositor", status: "limited", message: "Native Wayland support is enabled, but its capabilities depend on the active compositor." },
  windows: { session: "this Windows session", status: "available", message: "Computer use is ready. Apps that run as administrator may not respond to it." },
} as const;

function computerUseRuntime(): ComputerUseRuntime {
  const capability = computerUseCapability();
  if (capability.status === "unsupported") return { status: "unavailable", message: capability.message };
  if (!existsSync(binaryPath())) return { status: "unavailable", message: "The bundled CUA Driver executable is missing." };
  const { status, message } = DESKTOPS[capability.display as keyof typeof DESKTOPS];
  return { status, message };
}

export async function computerUsePermissions(): Promise<ComputerUsePermissions> {
  if (process.platform !== "darwin") {
    const runtime = computerUseRuntime();
    const ready = runtime.status !== "unavailable";
    return { accessibility: ready, screenRecording: ready, runtime };
  }
  const { currentMacOsPermissionStatus } = await cuaDriver();
  return currentMacOsPermissionStatus();
}

export async function requestComputerUsePermission(permission: ComputerUsePermission): Promise<ComputerUsePermissions> {
  if (process.platform !== "darwin") return computerUsePermissions();
  if (permission === "accessibility") {
    if (!systemPreferences.isTrustedAccessibilityClient(true)) await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    return computerUsePermissions();
  }
  const { openMacOSScreenRecordingSettings, requestMacOSPermissions } = await cuaElectron();
  const status = requestMacOSPermissions();
  if (!status.screenRecording) await probeScreenRecordingRegistration().catch(() => undefined);
  const next = await computerUsePermissions();
  if (!next.screenRecording) await openMacOSScreenRecordingSettings();
  return next;
}

function mcpConfig(connection: EmbeddedDriverConnection): ComputerUseRunConfig {
  return {
    status: "available",
    mcp: {
      command: connection.mcp.command,
      args: connection.mcp.args,
      env: Object.fromEntries(connection.mcp.environment.map(({ name, value }) => [name, value])),
    },
  };
}

export async function computerUseForRun(): Promise<ComputerUseRunConfig> {
  if (!acceptingRuns) return { status: "unavailable", message: "AI Coding Tool is quitting." };
  const capability = computerUseCapability();
  if (capability.status === "unsupported") return { status: "unavailable", message: capability.message };
  if (process.platform === "darwin") {
    const permissions = await computerUsePermissions();
    if (!acceptingRuns) return { status: "unavailable", message: "AI Coding Tool is quitting." };
    if (!permissions.accessibility || !permissions.screenRecording) return { status: "setup-required" };
  }
  const executable = binaryPath();
  if (!existsSync(executable)) return { status: "unavailable", message: "The bundled CUA Driver executable is missing." };
  try {
    if (!host) {
      const { EmbeddedCuaDriverHost: Host } = await cuaDriver();
      if (!acceptingRuns) return { status: "unavailable", message: "AI Coding Tool is quitting." };
      host = new Host(executable, bundleId);
    }
    return mcpConfig(host.connection() ?? await host.start());
  } catch (cause) {
    if (process.platform === "darwin") throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { status: "unavailable", message: `CUA Driver could not start in ${DESKTOPS[capability.display as keyof typeof DESKTOPS].session}: ${detail}` };
  }
}

export async function stopComputerUse() {
  acceptingRuns = false;
  if (!host) return;
  const current = host;
  host = null;
  try {
    await current.stop();
  } finally {
    current.uniffiDestroy();
  }
}

/** A canceled app shutdown permits the next run to create a fresh driver host. */
export function resumeComputerUse() {
  acceptingRuns = true;
}
