import { homedir } from "node:os";
import path from "node:path";

/** A path with a leading `~` written out, in either slash where the computer takes both. */
export function fromHome(named: string) {
  return named === "~" || named.startsWith("~/") || named.startsWith(`~${path.sep}`) ? path.join(homedir(), named.slice(1)) : named;
}
