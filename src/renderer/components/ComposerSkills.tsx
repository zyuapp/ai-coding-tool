import { useState } from "react";
import { LuSparkles as Sparkles } from "react-icons/lu";
import type { AvailableCommand } from "../../contracts/ipc";
import type { AgentEngine } from "../../domain/agent-engine";
import { isSlashCommand, MAX_APPENDED_SKILLS, type AppendedSkills } from "../../domain/skills";
import { MenuItem, MenuNote, MenuSearch } from "../ui/Menu";
import { SettingMenu } from "./ComposerSettings";

/** The skills every message carries, kept for each engine and picked from its own. */
export type ComposerSkillsProps = {
  appended: AppendedSkills;
  onToggle: (engine: AgentEngine, name: string, on: boolean) => void;
};

/** Lists past this many rows get a search field. */
const SEARCH_FROM = 8;

/** The engine's skills, those on first in the order they were turned on; one on that the engine no longer has stays so it can be turned off. */
function skillRows(commands: AvailableCommand[], on: string[]) {
  const offered = new Map(commands.filter((command) => command.skill).map((command) => [command.name, command.description] as const));
  return [
    ...on.map((name) => ({ name, description: offered.get(name), on: true, missing: !offered.has(name) })),
    ...[...offered].filter(([name]) => !on.includes(name)).map(([name, description]) => ({ name, description, on: false, missing: false })),
  ];
}

export function ComposerSkills({ appended, onToggle, engine, commands, engineLabel, prompt }: ComposerSkillsProps & {
  engine: AgentEngine;
  commands: AvailableCommand[];
  engineLabel: string;
  prompt: string;
}) {
  const [query, setQuery] = useState("");
  const on = appended[engine] ?? [];
  const rows = skillRows(commands, on);
  if (!rows.length || isSlashCommand(prompt)) return null;
  const full = on.length >= MAX_APPENDED_SKILLS;
  const needle = query.trim().toLowerCase();
  const shown = needle ? rows.filter((row) => row.name.toLowerCase().includes(needle)) : rows;
  return <SettingMenu
    anchored
    className={`composer-skills${on.length ? " on" : ""}`}
    label={`Skills: ${on.length ? on.join(", ") : "none"}`}
    tip={on.length ? `Skills: ${on.join(", ")}` : "Skills"}
    heading={`Skills on every ${engineLabel} message`}
    onOpen={() => setQuery("")}
    value={<span className="composer-skills-value"><Sparkles size={14} aria-hidden="true" />{on.length || null}</span>}
  >
    {() => <>
      {rows.length > SEARCH_FROM && <MenuSearch label="Search skills" value={query} onChange={setQuery} autoFocus />}
      {shown.map((row) => <MenuItem key={row.name} role="option" checked={row.on} disabled={!row.on && full}
        description={row.missing ? `Not installed for ${engineLabel}` : row.description}
        onClick={() => onToggle(engine, row.name, !row.on)}>{row.name}</MenuItem>)}
      {!shown.length && <MenuNote>No matches</MenuNote>}
    </>}
  </SettingMenu>;
}
