/** What a phone reads of one piece of the thread's background work: a subagent's log, or a workflow's agents. */
import type { SubagentStatus } from "../domain/run.js";
import type { WorkflowAgentState, WorkflowBar, WorkflowStatus } from "../domain/workflow.js";
import type { Count } from "./mobile.js";

/** What a query of kind "subagent" answers, or null while nothing has changed since the `seen` it named. */
export type MobileSubagentRead = {
  /** Names what this answer holds, for the next query to say it has seen. */
  mark: string;
  title: string;
  status: SubagentStatus;
  /** The status in words. */
  detail: string;
  facts: MobileFact[];
  prompt?: string;
  summary?: string;
  /** The end of its log, oldest first, and how many steps before it were left out. */
  steps: MobileAgentStep[];
  omitted: Count;
};

/** What it said, a `message` it was sent, or a tool it used, named in `title`, with what came of it. */
export type MobileAgentStep = { id: string; kind: "text" | "tool" | "message"; title?: string; text: string };

/** What a query of kind "workflow" answers. */
export type MobileWorkflowRead = {
  title: string;
  status: WorkflowStatus;
  /** How it stands, how many agents it has, and how long it has run. */
  detail: string;
  summary?: string;
  done: Count;
  failed: Count;
  total: Count;
  tokens: Count;
  toolCalls: Count;
  groups: MobileWorkflowGroup[];
  /** Of the agent the query named. */
  agent?: MobileWorkflowAgentRead;
};

export type MobileWorkflowGroup = { id: string; title: string; agents: MobileWorkflowAgent[] };

export type MobileWorkflowAgent = {
  index: Count;
  label: string;
  state: WorkflowAgentState;
  /** What it does now, or what it came back with. */
  note: string;
  /** How long it has run. */
  ran?: string;
  tokens?: Count;
  /** Where its wait and its run fall on the workflow's clock, in hundredths of its length. */
  bar: WorkflowBar;
};

/** One agent whole. Its prompt and result are the beginnings the workflow reported. */
export type MobileWorkflowAgentRead = { index: Count; facts: MobileFact[]; lastTool?: string; prompt?: string; result?: string; error?: string };
export type MobileFact = { label: string; value: string };
