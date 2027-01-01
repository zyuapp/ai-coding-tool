import { replyLine } from "./reply-line.js";
import { subagentModelLabel, type ModelCatalog } from "../domain/agent-engine.js";
import { subagentStatusLabel, type Subagent } from "../domain/run.js";

/** More than any list draws of it, so a long result costs no more than a short one. */
const LINE_LIMIT = 400;

/** One steady line per subagent: what it is doing now, or what it came back with, behind the model it was given when that was a choice. */
export function subagentLine(catalog: ModelCatalog, subagent: Subagent) {
  const model = subagentModelLabel(catalog, subagent);
  const line = subagent.status === "working"
    ? subagent.lastToolName ? `Using ${subagent.lastToolName}` : "Working"
    : replyLine(subagent.summary ?? "", LINE_LIMIT) ?? subagentStatusLabel(subagent.status);
  return model ? `${model} · ${line}` : line;
}
