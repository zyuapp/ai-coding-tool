import { LuSettings2 as Settings, LuSparkles as Sparkles } from "react-icons/lu";
import type { AvailableCommand } from "../../contracts/ipc";
import { isSlashCommand } from "../../domain/skills";
import { MenuEdgeAction, MenuItem } from "../ui/Menu";
import { SettingMenu } from "./ComposerSettings";

/** The skills every message carries, as the composer offers them: each can be left off this message alone. */
export type ComposerSkillsProps = {
  appended: string[];
  skipped: string[];
  onSkip: (name: string, skipped: boolean) => void;
  /** Opens the settings where the list is kept. A surface without settings of its own leaves it out. */
  onOpenSettings?: () => void;
};

/**
 * Which appended skills the engine has. While nothing is known of its skills, as before they load or
 * when they could not be read, every one is taken to be there.
 */
function installedOn(commands: AvailableCommand[]) {
  const skills = new Set(commands.filter((command) => command.skill).map((command) => command.name));
  return (name: string) => skills.size === 0 || skills.has(name);
}

export function ComposerSkills({ appended, skipped, onSkip, onOpenSettings, commands, engineLabel, prompt }: ComposerSkillsProps & {
  commands: AvailableCommand[];
  engineLabel: string;
  prompt: string;
}) {
  if (!appended.length || isSlashCommand(prompt)) return null;
  const installed = installedOn(commands);
  const riding = appended.filter((name) => installed(name) && !skipped.includes(name));
  const named = riding.length ? riding.join(", ") : "No skills";
  return <SettingMenu
    className="composer-skills"
    label={`Skills: ${named}`}
    tip={riding.length ? `Skills: ${named}` : "No skills on this message"}
    heading="Skills on this message"
    value={<span className={`composer-skills-value${riding.length ? "" : " off"}`}><Sparkles size={14} aria-hidden="true" />{riding.length}</span>}
  >
    {(close) => <>
      {appended.map((name) => {
        const missing = !installed(name);
        const on = !missing && !skipped.includes(name);
        return <MenuItem key={name} role="option" checked={on} disabled={missing}
          description={missing ? `Not installed for ${engineLabel}` : undefined}
          onClick={() => onSkip(name, on)}>{name}</MenuItem>;
      })}
      {onOpenSettings && <MenuEdgeAction mark={<Settings size={14} />} onClick={() => { close(); onOpenSettings(); }}>Edit skills…</MenuEdgeAction>}
    </>}
  </SettingMenu>;
}
