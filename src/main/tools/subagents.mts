import { z } from "zod";
import { MAX_PROMPT_LENGTH, type RunOperation } from "../../contracts/ipc.js";
import { MAX_SUBAGENT_DESCRIPTION, type RunControlCommand } from "../../contracts/run-commands.js";
import { leadsThreads, type CoordinationRole } from "../../domain/coordination.js";
import { effortFieldOf, engineField, modelFieldOf } from "./model-fields.mjs";
import { bindTools, defineTool, type ToolDefinition } from "./tool-definition.mjs";
import type { ToolServer } from "./tool-server.mjs";

const SUBAGENT_SERVER_NAME = "aicodingtool-subagents";

export type SubagentStart = Omit<Extract<RunControlCommand, { type: "subagent.start" }>, "type" | "taskId">;

/** Hands work to a subagent the app runs for the calling thread, and says what it started on. */
export type SubagentBridge = { start(subagent: SubagentStart): Promise<string> };

async function report(work: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await work() }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `Subagent error: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
  }
}

const SUBAGENT_TOOLS: readonly ToolDefinition<SubagentBridge>[] = [
  defineTool({
    name: "start_subagent",
    description: "Start a subagent on any model in the app, from any provider, to do a piece of this thread's work. Use it when the work should run on a model your own subagents cannot run on, such as when the user names one. It works in this thread's checkout with this thread's permissions, can edit files, and shows in the thread's Subagents panel. Returns at once: what it comes back with reaches you by itself as a message, so never poll or wait for it. Call it several times to run several at once.",
    input: {
      description: z.string().trim().min(1).max(MAX_SUBAGENT_DESCRIPTION).describe("A few words naming what the subagent does."),
      prompt: z.string().trim().min(1).max(MAX_PROMPT_LENGTH).describe("The subagent's whole task. It has none of this conversation's context and cannot ask anything back, so say everything it needs, what to return, and whether it may change files."),
      model: modelFieldOf("the subagent", "run on this thread's own model."),
      engine: engineField,
      effort: effortFieldOf("the subagent", "inherit this thread's effort when the selected model supports it, or the nearest one it does."),
    },
    readOnly: false,
    run: (bridge, args) => report(() => bridge.start({
      description: args.description,
      prompt: args.prompt,
      ...(args.model ? { model: args.model } : {}),
      ...(args.engine ? { engine: args.engine } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
    })),
  }),
];

const subagentInstructions = `To hand work to a subagent on a model your own subagents cannot run on, including one from another provider, call start_subagent. For a subagent on a model of your own, use your own. Start a thread instead only when the user asks for a thread. A subagent's result arrives by itself as a message: go on with other work meanwhile, or end your turn if there is none, and you are woken when it lands.`;

export const SUBAGENT_SERVER: ToolServer<{ subagents?: SubagentBridge; operation?: RunOperation; coordinationRole?: CoordinationRole }> = {
  name: SUBAGENT_SERVER_NAME,
  definitions: SUBAGENT_TOOLS,
  /** Starting one reaches only the app: what the subagent goes on to do is held to the thread's own mode. */
  grants: "all",
  /** A coordinator delegates only to threads the user can see. */
  serve: (run) => run.subagents && run.operation?.type !== "review" && !leadsThreads(run.coordinationRole) ? bindTools(run.subagents, SUBAGENT_TOOLS) : undefined,
  brief: (offers) => offers() ? [subagentInstructions] : [],
};
