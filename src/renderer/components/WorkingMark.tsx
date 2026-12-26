import type { HTMLAttributes } from "react";
import type { IconBaseProps, IconType } from "react-icons";
import { useBeat } from "../second-clock";
import { turnMark } from "../working-turn";

/** The ring of beads that says work is running: a light runs round it once a second. */
export function WorkingMark({ className = "task-spinner", ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span {...props} ref={turnMark} className={className} />;
}

/** An icon for something under way, which dims every other second. */
export function WorkingIcon({ icon: Icon, className = "", ...props }: { icon: IconType } & IconBaseProps) {
  return <Icon {...props} className={`working-icon ${className}`.trim()} data-dim={useBeat() % 2 === 1 || undefined} />;
}
