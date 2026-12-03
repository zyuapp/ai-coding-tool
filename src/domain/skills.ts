/** How many skills may ride every message. */
export const MAX_APPENDED_SKILLS = 12;

const MAX_SKILL_NAME = 200;

/** A name as the `/` menu offers it: one word, no slash. */
export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SKILL_NAME && !/[\s/]/.test(value);
}

/** A stored list read back: unreadable names dropped, repeats folded, at most {@link MAX_APPENDED_SKILLS}. */
export function skillList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter(isSkillName))].slice(0, MAX_APPENDED_SKILLS);
}

/** Whether the prompt is a slash command, which reaches the engine exactly as typed. */
export function isSlashCommand(text: string) {
  return text.trimStart().startsWith("/");
}

/** The skills a message carries: every appended one not turned off for it. A slash command carries none. */
export function skillsForMessage(appended: readonly string[], skipped: readonly string[], text: string): string[] {
  if (isSlashCommand(text)) return [];
  return appended.filter((name) => !skipped.includes(name));
}
