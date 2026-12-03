import { useCallback, useMemo, useRef, useState } from "react";
import { LuPlus as Plus, LuSparkles as Sparkles } from "react-icons/lu";
import { AGENT_ENGINES, engineLabel, type AgentEngine, type EngineReadiness } from "../../domain/agent-engine";
import { rankedMatches } from "../../domain/match-rank";
import { MAX_APPENDED_SKILLS } from "../../domain/skills";
import { useDismissibleLayer } from "../focus";
import { useEngineSkills } from "../use-agent-commands";
import { Button } from "../ui/Button";
import { AnchoredMenuList, type MenuEntry } from "./PopoverMenu";
import { SettingRowBase, useRowListFocus } from "./SettingRow";
import { SettingsSection } from "./SettingsLayout";

export type AppendedSkillsProps = {
  appended: string[];
  onChange: (skills: string[]) => void;
};

/** One skill as the engines offer it: what it says it does, and which of them have it. */
type SkillEntry = { name: string; description: string; engines: AgentEngine[] };

function firstSentence(description: string) {
  const sentence = description.split(/(?<=[.!?])\s/, 1)[0]!.trim();
  return sentence.length > 140 ? `${sentence.slice(0, 137).trimEnd()}…` : sentence;
}

function listed(engines: readonly AgentEngine[]) {
  const names = engines.map(engineLabel);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}

function skillCatalog(skills: ReadonlyMap<AgentEngine, { name: string; description: string }[]>): Map<string, SkillEntry> {
  const catalog = new Map<string, SkillEntry>();
  for (const [engine, offered] of skills) {
    for (const skill of offered) {
      const entry = catalog.get(skill.name) ?? { name: skill.name, description: "", engines: [] };
      if (!entry.description && skill.description) entry.description = firstSentence(skill.description);
      entry.engines.push(engine);
      catalog.set(skill.name, entry);
    }
  }
  return catalog;
}

/** What a row says under its name: what the skill does, then the engines it is missing from. */
function skillDescription(entry: SkillEntry | undefined, ready: readonly AgentEngine[], loading: boolean) {
  if (loading) return undefined;
  const missing = ready.filter((engine) => !entry?.engines.includes(engine));
  const note = !entry ? "Not installed" : missing.length ? `Not installed for ${listed(missing)}` : "";
  return <>
    {entry?.description && <p>{entry.description}</p>}
    {note && <p className="appended-skill-missing">{note}</p>}
  </>;
}

function AddSkillMenu({ catalog, appended, loading, onAdd }: { catalog: Map<string, SkillEntry>; appended: string[]; loading: boolean; onAdd: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const anchorRef = useCallback((element: HTMLButtonElement | null) => {
    trigger.current = element;
    setAnchor(element);
  }, []);
  const close = () => { setOpen(false); setQuery(""); };
  useDismissibleLayer(open, [root, menu], close, trigger);
  const offered = [...catalog.values()].filter((entry) => !appended.includes(entry.name)).sort((a, b) => a.name.localeCompare(b.name));
  const entries: MenuEntry[] = rankedMatches(offered, query, (entry) => [entry.name, entry.description]).map((entry) => ({
    label: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    icon: <Sparkles size={14} aria-hidden="true" />,
    onSelect: () => onAdd(entry.name),
  }));
  const full = appended.length >= MAX_APPENDED_SKILLS;
  return (
    <div ref={root} className="appended-skill-add">
      <Button ref={anchorRef} icon={<Plus size={14} aria-hidden="true" />} disabled={full} aria-haspopup="menu" aria-expanded={open}
        {...(full ? { "data-tip": `Up to ${MAX_APPENDED_SKILLS} skills` } : {})}
        onClick={() => open ? close() : setOpen(true)}>Add skill</Button>
      {open && anchor && <AnchoredMenuList entries={entries} onClose={close} className="appended-skill-menu" anchor={anchor} menuRef={menu}
        search={{ value: query, label: "Search skills", onChange: setQuery }}
        empty={<p className="menu-note">{loading ? "Loading skills…" : query.trim() ? "No matches" : "No other skills installed"}</p>} />}
    </div>
  );
}

/** The skills every message carries, kept on the Engines page since each engine has its own. */
export function AppendedSkillsSection({ appended, onChange, engineAccess }: AppendedSkillsProps & { engineAccess: Record<AgentEngine, EngineReadiness> }) {
  const ready = useMemo(() => AGENT_ENGINES.filter((engine) => engineAccess[engine].access === "ready"), [engineAccess]);
  const skills = useEngineSkills(ready);
  const catalog = useMemo(() => skillCatalog(skills ?? new Map()), [skills]);
  const focus = useRowListFocus<HTMLElement>();
  return (
    <SettingsSection ref={focus.ref} onClickCapture={focus.onClickCapture} setting="engines.skills" description="Added to every message you send."
      action={<AddSkillMenu catalog={catalog} appended={appended} loading={skills === null} onAdd={(name) => onChange([...appended, name])} />}>
      {appended.length === 0
        ? <p className="settings-empty">No skills yet.</p>
        : appended.map((name) => (
          <SettingRowBase key={name} className="appended-skill-row" title={name}
            leading={<span className="setting-glyph" aria-hidden="true"><Sparkles size={16} /></span>}
            description={skillDescription(catalog.get(name), ready, skills === null)}>
            <Button aria-label={`Remove ${name}`} onClick={() => onChange(appended.filter((item) => item !== name))}>Remove</Button>
          </SettingRowBase>
        ))}
    </SettingsSection>
  );
}
