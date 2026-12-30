import { cp, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code shortens a longer name and adds a hash of its own, which nothing here can work out. */
const MAX_NAME = 200;

/** Where Claude Code keeps what it holds about a folder, named after the folder's path. Null for a path too long to tell. */
function folderFor(root: string, configDir: string) {
  const name = root.replace(/[^a-zA-Z0-9]/g, "-");
  return name.length > MAX_NAME ? null : join(configDir, "projects", name);
}

/**
 * What Claude remembers about a project, copied to where it looks once the project's folder has moved.
 * Conversations are found from any folder, but memory only under the folder's own path. One already
 * kept under the new path stays as it is.
 */
export async function carryClaudeMemory(from: string, to: string, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")): Promise<void> {
  const [left, landed] = [folderFor(from, configDir), folderFor(to, configDir)];
  if (!left || !landed || left === landed) return;
  const held = async (folder: string) => (await readdir(join(folder, "memory")).catch(() => [])).length > 0;
  if (await held(landed) || !await held(left)) return;
  await cp(join(left, "memory"), join(landed, "memory"), { recursive: true });
}
