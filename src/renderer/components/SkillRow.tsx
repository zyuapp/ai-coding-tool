import { LuSparkles as Sparkles } from "react-icons/lu";
import { AttachedPill, AttachedRow } from "./AttachedPill";

/** The skills a sent message asked for, as quiet pills under it. */
export function SkillRow({ skills }: { skills: string[] }) {
  if (skills.length === 0) return null;
  return (
    <AttachedRow className="skill-row" label="Skills">
      {skills.map((name) => (
        <AttachedPill key={name} className="skill-pill" removeLabel="" removeClassName="">
          <span className="attached-pill-face" data-tip="Skill">
            <Sparkles size={12} aria-hidden="true" />
            <strong>{name}</strong>
          </span>
        </AttachedPill>
      ))}
    </AttachedRow>
  );
}
