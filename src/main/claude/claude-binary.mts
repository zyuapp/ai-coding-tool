import type { EngineCommand } from "../agent/engine-module.mjs";

export const claudeBinary: EngineCommand = {
  command: "claude",
  packageName: "@anthropic-ai/claude-code",
  install: "curl -fsSL https://claude.ai/install.sh | bash",
  windowsInstall: "irm https://claude.ai/install.ps1 | iex",
  isNative: (realPath) => /\/\.local\/bin\/claude(?:\.exe)?$/.test(realPath) || realPath.includes("/.local/share/claude/"),
};
