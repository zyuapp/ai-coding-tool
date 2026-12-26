import type { CSSProperties, HTMLAttributes } from "react";
import type { IconBaseProps, IconType } from "react-icons";
import { useBeat } from "../second-clock";

/** The marble that says work is running: it turns one notch a second. */
export function WorkingMark({ className = "task-spinner", ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span {...props} className={className} style={{ "--notch": useBeat() } as CSSProperties} />;
}

/** An icon for something under way, which dims every other second. */
export function WorkingIcon({ icon: Icon, className = "", ...props }: { icon: IconType } & IconBaseProps) {
  return <Icon {...props} className={`working-icon ${className}`.trim()} data-dim={useBeat() % 2 === 1 || undefined} />;
}
