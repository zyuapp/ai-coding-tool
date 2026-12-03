import { isAgentEngine, type AgentEngine } from "./agent-engine.js";

/** How many skills may ride every message on one engine. */
export const MAX_APPENDED_SKILLS = 12;

const MAX_SKILL_NAME = 200;

/** The skills each engine adds to every message, by the names its `/` menu offers. */
export type AppendedSkills = Partial<Record<AgentEngine, string[]>>;

/** A name as the `/` menu offers it: one word, no slash. */
export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SKILL_NAME && !/[\s/]/.test(value);
}

/** A stored list read back: unreadable names dropped, repeats folded, at most {@link MAX_APPENDED_SKILLS}. */
function skillList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isSkillName))].slice(0, MAX_APPENDED_SKILLS);
}

/** Stored lists read back, keeping only known engines with a skill on them. */
export function appendedSkillsOf(value: unknown): AppendedSkills {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([engine, names]) => {
    const list = skillList(names);
    return isAgentEngine(engine) && list.length ? [[engine, list]] : [];
  }));
}

/** The lists with one skill turned on or off for an engine. A full list takes no more. */
export function withAppendedSkill(appended: AppendedSkills, engine: AgentEngine, name: string, on: boolean): AppendedSkills {
  const current = appended[engine] ?? [];
  if (current.includes(name) === on || (on && current.length >= MAX_APPENDED_SKILLS)) return appended;
  const next = on ? [...current, name] : current.filter((item) => item !== name);
  const { [engine]: _left, ...others } = appended;
  return next.length ? { ...others, [engine]: next } : others;
}

/** Whether the prompt is a slash command, which reaches the engine exactly as typed. */
export function isSlashCommand(text: string) {
  return text.trimStart().startsWith("/");
}

/** The skills a message to this engine carries. A slash command carries none. */
export function skillsForMessage(appended: AppendedSkills, engine: AgentEngine, text: string): string[] {
  return isSlashCommand(text) ? [] : appended[engine] ?? [];
}
