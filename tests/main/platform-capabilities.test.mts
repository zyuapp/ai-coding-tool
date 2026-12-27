import assert from "node:assert/strict";
import { test } from "vitest";
import { automaticUpdatesAvailable, computerUseCapability, linuxDisplayServer, linuxWindowCaptureBackend, loginShellSessionOptions, manualUpdateRecovery, windowCaptureCapability, windowFrameOptions } from "../../src/main/platform-capabilities.ts";

test("Linux display capability distinguishes X11, XWayland, native Wayland, and headless sessions", () => {
  assert.equal(linuxDisplayServer({ DISPLAY: ":0" }), "x11");
  assert.equal(linuxDisplayServer({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }), "xwayland");
  assert.equal(linuxDisplayServer({ WAYLAND_DISPLAY: "wayland-0" }), "wayland");
  assert.equal(linuxDisplayServer({ XDG_SESSION_TYPE: "wayland" }), "none", "a login type is not a usable display connection");
});

test("computer use admits X11 and explicit native Wayland, and explains unavailable sessions", () => {
  assert.deepEqual(computerUseCapability("linux", { DISPLAY: ":1" }), { status: "available", display: "x11" });
  const wayland = computerUseCapability("linux", { WAYLAND_DISPLAY: "wayland-1" });
  assert.equal(wayland.status, "unsupported");
  if (wayland.status === "unsupported") assert.match(wayland.message, /opt-in.*CUA_DRIVER_RS_ENABLE_WAYLAND/i);
  assert.deepEqual(computerUseCapability("linux", { WAYLAND_DISPLAY: "wayland-1", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" }), { status: "available", display: "wayland" });
  const headless = computerUseCapability("linux", {});
  assert.equal(headless.status, "unsupported");
  if (headless.status === "unsupported") assert.match(headless.message, /DISPLAY.*WAYLAND_DISPLAY/);
  assert.deepEqual(computerUseCapability("darwin", {}), { status: "available", display: "macos" });
  assert.deepEqual(computerUseCapability("win32", {}), { status: "available", display: "windows" });
});

test("global capture leaves unimplemented Wayland compositors unavailable", () => {
  assert.deepEqual(windowCaptureCapability("linux", { DISPLAY: ":1" }), { status: "available", display: "x11" });
  const xwayland = windowCaptureCapability("linux", { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-1" });
  assert.equal(xwayland.status, "unsupported");
  if (xwayland.status === "unsupported") assert.match(xwayland.message, /not available.*Wayland.*Hyprland and X11/i);
  const sessionType = windowCaptureCapability("linux", { DISPLAY: ":1", XDG_SESSION_TYPE: "wayland" });
  assert.equal(sessionType.status, "unsupported", "the session type still fails closed when WAYLAND_DISPLAY was not inherited");
  const wayland = windowCaptureCapability("linux", { WAYLAND_DISPLAY: "wayland-1" });
  assert.equal(wayland.status, "unsupported");
  if (wayland.status === "unsupported") assert.match(wayland.message, /not available.*Wayland/i);
});

test("Hyprland capture uses its compositor for both native Wayland and XWayland apps", () => {
  const environment = { WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "hyprland-test", XDG_SESSION_TYPE: "wayland" };
  assert.equal(linuxWindowCaptureBackend(environment), "hyprland");
  assert.deepEqual(windowCaptureCapability("linux", environment), { status: "available", display: "wayland" });
  assert.equal(linuxWindowCaptureBackend({ ...environment, DISPLAY: ":0" }), "hyprland");
  assert.deepEqual(windowCaptureCapability("linux", { ...environment, DISPLAY: ":0" }), { status: "available", display: "xwayland" });
  assert.equal(linuxWindowCaptureBackend({ ...environment, WAYLAND_DISPLAY: undefined, DISPLAY: ":0" }), null);
  assert.equal(linuxWindowCaptureBackend({ WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "Hyprland" }), null, "a desktop label alone is not a compositor connection");
});

test("manual update recovery keeps the macOS location and names the Linux artifact", () => {
  assert.equal(manualUpdateRecovery("darwin"), "Download the new version and replace the app in Applications.");
  assert.equal(manualUpdateRecovery("linux"), "Download the new AppImage and replace the one you run.");
  assert.equal(automaticUpdatesAvailable("darwin", {}), true);
  assert.equal(automaticUpdatesAvailable("linux", { APPIMAGE: "/opt/AI Coding Tool.AppImage" }), true);
  assert.equal(automaticUpdatesAvailable("linux", {}), false);
});

test("desktop chrome keeps macOS inset controls", () => {
  assert.equal(windowFrameOptions("darwin").titleBarStyle, "hiddenInset");
  assert.deepEqual(windowFrameOptions("linux"), {});
});

test("Linux login-shell probes leave the terminal's job-control session", () => {
  assert.deepEqual(loginShellSessionOptions("linux"), { detached: true });
  assert.deepEqual(loginShellSessionOptions("darwin"), {}, "macOS keeps its existing spawn behavior");
});
