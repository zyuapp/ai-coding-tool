import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { carryClaudeMemory } from "../../../src/main/claude/claude-project-memory.mts";

test("a moved project keeps what Claude remembers, and never writes over what is kept in its new place", async () => {
  const config = await mkdtemp(path.join(tmpdir(), "aicodingtool-claude-"));
  const memory = (name: string) => path.join(config, "projects", name, "memory");
  const remember = async (name: string, text: string) => {
    await mkdir(memory(name), { recursive: true });
    await writeFile(path.join(memory(name), "MEMORY.md"), text);
  };
  await remember("-code-x-ai-news", "old");
  await carryClaudeMemory("/code/x-ai-news", "/code/oh_no", config);
  assert.equal(await readFile(path.join(memory("-code-oh-no"), "MEMORY.md"), "utf8"), "old");

  await remember("-code-taken", "its own");
  await carryClaudeMemory("/code/x-ai-news", "/code/taken", config);
  assert.equal(await readFile(path.join(memory("-code-taken"), "MEMORY.md"), "utf8"), "its own");
});
