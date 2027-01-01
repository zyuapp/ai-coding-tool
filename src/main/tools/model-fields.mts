/** How every tool that starts work on a model takes the model, its engine and its effort. `runs` names what the work runs as. */
import { z } from "zod";
import { AGENT_EFFORTS, AGENT_ENGINES, BUILT_IN_MODELS, isModelId, modelsFor, type AgentEngine, type AgentModel } from "../../domain/agent-engine.js";
import type { AgentEffort } from "../../domain/run.js";

const builtIn = AGENT_ENGINES.flatMap((engine) => modelsFor(BUILT_IN_MODELS, engine).map((model) => ({ engine, model: model.id, label: model.label })));
const modelIds = [...new Set(builtIn.map(({ model }) => model))];
/** An id with the name the picker gives it, where that name is not the id itself, so a caller told "sol" knows which id it is. */
const namedId = (id: AgentModel) => {
  const label = builtIn.find(({ model }) => model === id)?.label;
  return label && label.toLowerCase() !== id ? `${id} (${label})` : id;
};
/**
 * Models an engine names for itself are only known to the window, which refuses one no engine
 * offers, so any well-formed id is taken here and the built-in ones are named to the caller.
 */
/** A name said with spaces, as "GLM 5.3 Flash", is taken hyphenated, which the window reads as the same name. */
export const modelFieldOf = (runs: string, omitted: string) => z.string().trim().max(256).transform((name) => name.replace(/\s+/g, "-"))
  .refine(isModelId, `Not a model ${runs} can run on.`).optional().describe(
    `Model for ${runs}: one of ${modelIds.map(namedId).join(", ")}; an engine (${AGENT_ENGINES.join(", ")}) for that engine's default model; or any other model in the app's model picker. Name a model by its id or by the name the picker shows; a name several providers offer resolves to the one the user pinned. Omit to ${omitted}`,
  );
export const engineField = z.enum(AGENT_ENGINES as [AgentEngine, ...AgentEngine[]]).optional().describe("The engine to run model on, needed only when more than one engine offers it.");
export const effortFieldOf = (runs: string, omitted: string) => z.enum(AGENT_EFFORTS as [AgentEffort, ...AgentEffort[]]).optional().describe(
  `Effort for ${runs}. Omit to ${omitted}`,
);
