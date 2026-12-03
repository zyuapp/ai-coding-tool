import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { unqualifiedSkillName } from "../app-plugin.mjs";

/** Each command Claude offers, by the name the `/` menu shows and by its own. */
export function skillNamesOf(commands: readonly Pick<SlashCommand, "name">[]): Map<string, string> {
  return new Map(commands.flatMap((command) => [[command.name, command.name], [unqualifiedSkillName(command.name), command.name]] as const));
}

/**
 * Claude loads a skill only through its Skill tool, so the skills a message asks for are named after
 * it. A name the session does not offer is dropped; with nothing known, every name is passed on.
 */
export function promptWithSkills(prompt: string, skills: readonly string[] | undefined, known: ReadonlyMap<string, string>): string {
  if (!skills?.length) return prompt;
  const names = [...new Set(skills.flatMap((name) => known.size === 0 ? [name] : known.has(name) ? [known.get(name)!] : []))];
  if (!names.length) return prompt;
  return `${prompt}\n\n<system-reminder>\nThe user attached ${names.length === 1 ? "this skill" : "these skills"} to the message above: ${names.join(", ")}. Load each one with the Skill tool, unless this conversation already has it loaded, and follow it while you work on the message.\n</system-reminder>`;
}
