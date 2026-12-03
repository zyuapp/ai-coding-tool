import assert from "node:assert/strict";
import { test } from "vitest";
import { promptWithSkills, skillNamesOf } from "../../../src/main/claude/claude-skills.mts";

test("a message's skills are named to Claude as the session knows them, and one it lacks is left out", () => {
  const known = skillNamesOf([{ name: "aicodingtool:visualize" }, { name: "grilling" }]);
  const prompt = promptWithSkills("Chart it", ["visualize", "grilling", "missing"], known);
  assert.ok(prompt.startsWith("Chart it\n\n"));
  assert.match(prompt, /these skills to the message above: aicodingtool:visualize, grilling\./);
  assert.equal(promptWithSkills("Chart it", ["missing"], known), "Chart it");
});
