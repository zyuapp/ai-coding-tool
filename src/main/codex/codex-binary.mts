import type { EngineCommand } from "../agent/engine-module.mjs";

/** npm nests the platform's package in Codex's own or lifts it beside, and installs only the one the computer needs. */
const windowsPrograms = [["x64", "x86_64"], ["arm64", "aarch64"]].flatMap(([arch, target]) =>
  ["node_modules/@openai", ".."].map((folder) => `${folder}/codex-win32-${arch}/vendor/${target}-pc-windows-msvc/bin/codex.exe`));

export const codexBinary: EngineCommand = {
  command: "codex",
  packageName: "@openai/codex",
  install: "brew install --cask codex",
  windowsInstall: "npm install -g @openai/codex",
  isNative: (realPath) => realPath.includes("/packages/standalone/"),
  windowsPrograms,
};
