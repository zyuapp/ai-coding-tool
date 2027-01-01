/** What a phone draws of one subagent or workflow, in the words the desktop's panels say it. */
import type { MobileFact, MobileSubagentRead, MobileWorkflowAgent, MobileWorkflowAgentRead, MobileWorkflowRead } from "../contracts/mobile-background.js";
import { effortLabel, subagentModelLabel, type ModelCatalog } from "../domain/agent-engine.js";
import { subagentStatusLabel, type Subagent, type SubagentActivity } from "../domain/run.js";
import { agentStateIn, formatElapsed, workflowAgentCounts, workflowAgentDuration, workflowAgentNote, workflowBar, workflowGroups, workflowNow, workflowSpan, workflowStatusLabel, type Workflow, type WorkflowAgent } from "../domain/workflow.js";
import { clipText } from "./thread-projection.js";

/** How many of a log's steps travel unless the phone asks for more. */
const AGENT_STEPS = 60;

/** How much of one step, or of the prompt, travels. */
const AGENT_TEXT_LIMIT = 8_000;

const NOTE_LIMIT = 300;

/** The subagent with `log` as its whole log, or null when `seen` is what the phone already holds. */
export function subagentRead(catalog: ModelCatalog, subagent: Subagent, log: readonly SubagentActivity[], limit = AGENT_STEPS, seen?: string): MobileSubagentRead | null {
  const steps = log.slice(-limit);
  const facts = factsOf([
    ["Model", subagentModelLabel(catalog, subagent) ?? subagent.model],
    ["Effort", subagent.effort === undefined ? undefined : effortLabel(subagent.effort)],
    ["Type", subagent.agentType],
    ["Tokens", subagent.totalTokens?.toLocaleString("en-US")],
    ["Last tool", subagent.lastToolName],
  ]);
  const mark = markOf([subagent.description, subagent.status, facts, subagent.prompt, subagent.summary, log.length, log.at(-1)?.text, limit]);
  if (mark === seen) return null;
  return {
    mark,
    title: subagent.description,
    status: subagent.status,
    detail: subagentStatusLabel(subagent.status),
    facts,
    ...(subagent.prompt ? { prompt: clipText(subagent.prompt, AGENT_TEXT_LIMIT) } : {}),
    ...(subagent.summary ? { summary: clipText(subagent.summary, AGENT_TEXT_LIMIT) } : {}),
    steps: steps.map(({ id, kind, title, text }) => ({ id, kind, ...(title ? { title } : {}), text: clipText(text, AGENT_TEXT_LIMIT) })),
    omitted: log.length - steps.length,
  };
}

/** A short mark that changes when anything in `parts` does. */
function markOf(parts: unknown[]): string {
  const text = JSON.stringify(parts);
  let hash = 5_381;
  for (let index = 0; index < text.length; index += 1) hash = (Math.imul(hash, 33) ^ text.charCodeAt(index)) >>> 0;
  return `${hash.toString(36)}:${text.length}`;
}

export function workflowRead(workflow: Workflow, at: number, index?: number): MobileWorkflowRead {
  const now = workflowNow(workflow, at);
  const span = workflowSpan(workflow, now);
  const { done, failed } = workflowAgentCounts(workflow);
  const total = workflow.agents.length;
  const agent = index === undefined ? undefined : workflow.agents.find((item) => item.index === index);
  return {
    title: workflow.name,
    status: workflow.status,
    detail: `${workflowStatusLabel(workflow)} · ${total} ${total === 1 ? "agent" : "agents"} · ${formatElapsed(now - workflow.startedAt)}`,
    ...(workflow.status !== "running" && workflow.summary ? { summary: clipText(workflow.summary, AGENT_TEXT_LIMIT) } : {}),
    done, failed, total,
    tokens: workflow.totalTokens,
    toolCalls: workflow.totalToolCalls,
    groups: workflowGroups(workflow).map(({ key, title, agents }) => ({
      id: key, title,
      agents: agents.map((item): MobileWorkflowAgent => {
        const state = agentStateIn(workflow, item);
        const ran = workflowAgentDuration(item, now);
        return {
          index: item.index, label: item.label, state, note: clipText(workflowAgentNote(item, state), NOTE_LIMIT),
          ...(ran === undefined ? {} : { ran: formatElapsed(ran) }), ...(item.tokens ? { tokens: item.tokens } : {}), bar: workflowBar(item, span, now),
        };
      }),
    })),
    ...(agent ? { agent: workflowAgentRead(agent, now) } : {}),
  };
}

/** The facts that were reported. */
function factsOf(entries: [string, string | undefined][]): MobileFact[] {
  return entries.flatMap(([label, value]) => value ? [{ label, value }] : []);
}

function workflowAgentRead(agent: WorkflowAgent, now: number): MobileWorkflowAgentRead {
  const waited = agent.queuedAt !== undefined && agent.startedAt !== undefined ? agent.startedAt - agent.queuedAt : undefined;
  const ran = workflowAgentDuration(agent, now);
  const facts = factsOf([
    ["Phase", agent.phaseTitle],
    ["Model", agent.model],
    ["Type", agent.agentType],
    ["Works in", agent.isolation === undefined ? undefined : agent.isolation === "worktree" ? "A worktree" : "Another machine"],
    ["Waited", waited === undefined ? undefined : formatElapsed(waited)],
    ["Ran", agent.cached ? "Replayed from an earlier run" : ran === undefined ? undefined : formatElapsed(ran)],
    ["Attempt", agent.attempt !== undefined && agent.attempt > 1 ? String(agent.attempt) : undefined],
    ["Retried because", agent.attempt !== undefined && agent.attempt > 1 ? agent.lastAttemptReason : undefined],
    ["Tokens", agent.tokens?.toLocaleString("en-US")],
    ["Tool calls", agent.toolCalls === undefined ? undefined : String(agent.toolCalls)],
    ["Last tool", agent.lastToolName],
  ]);
  return {
    index: agent.index,
    facts,
    ...(agent.lastToolSummary ? { lastTool: agent.lastToolSummary } : {}),
    ...(agent.promptPreview ? { prompt: agent.promptPreview } : {}),
    ...(agent.resultPreview ? { result: agent.resultPreview } : {}),
    ...(agent.error ? { error: agent.error } : {}),
  };
}
