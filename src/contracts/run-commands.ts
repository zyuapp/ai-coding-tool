import { isReviewTarget, type ReviewTarget } from "../domain/review.js";
import { isAgentEffort, isAgentEngine, type AgentEngine } from "../domain/agent-engine.js";
import type { AgentEffort } from "../domain/run.js";
import { agentThread, boolean, literals, namesThread, optional, optionalText, text, type Declarations } from "./command-declaration.js";
import { isString, MAX_PROMPT_LENGTH } from "./ipc.js";
import * as phone from "./phone-commands.js";

/** The most text a subagent is named by. */
export const MAX_SUBAGENT_DESCRIPTION = 200;

export type RunControlCommand =
  /** Hands a piece of a thread's work to a subagent the app runs for it, on any model. What it comes back with reaches the thread on its own. */
  | { type: "subagent.start"; taskId: string; description: string; prompt: string; model?: string; engine?: AgentEngine; effort?: AgentEffort }
  /** Says more to a subagent the app runs, named by its ID or exact description: it takes it in as it works, or goes back to work with all it knew. */
  | { type: "subagent.message"; taskId: string; subagent: string; text: string }
  | { type: "resource.resume"; taskId: string }
  | { type: "run.cancel"; taskId?: string }
  /** Compacts an idle thread whose model compacts on request, without adding a user message to it. */
  | { type: "run.compact"; taskId?: string }
  | { type: "question.set-answer"; taskId: string; runId: string; requestId: string; questionId: string; text: string }
  | { type: "question.answer"; taskId: string; runId: string; requestId: string; questionId: string; text?: string }
  /** Declines a question, so the agent goes on without an answer to it. */
  | { type: "question.dismiss"; taskId: string; runId: string; requestId: string; questionId: string }
  | { type: "run.decide"; allow: boolean; taskId: string; runId: string; approvalId: string }
  /** Kills one process the run left running, without ending the run. */
  | { type: "run.stop-process"; taskId?: string; processId: string }
  /** Picks a thread paused by its usage limit back up now. */
  | { type: "limit.resume"; taskId: string }
  /** Takes a thread paused by its usage limit out of line, so it stays where the limit left it. */
  | { type: "limit.cancel"; taskId: string };

/** The review picker of an engine that reviews natively, and the review turn it starts. */
export type ReviewCommand =
  | { type: "review.open"; taskId?: string }
  | { type: "review.close" }
  | { type: "review.set-step"; step: "targets" | "base" | "commit" | "custom" }
  | { type: "review.start"; taskId?: string; target: ReviewTarget };

const decides: phone.PhoneRule = (command) => phone.isString(command.taskId) && phone.isString(command.runId) && phone.isString(command.approvalId) && typeof command.allow === "boolean";

const stopsProcess: phone.PhoneRule = (command) => phone.namesThread(command) && phone.isString(command.processId);

const addressesQuestion: phone.PhoneRule = (command) => phone.isString(command.taskId) && phone.isString(command.runId)
  && phone.isString(command.requestId) && phone.isString(command.questionId);

const answers: phone.PhoneRule = (command) => addressesQuestion(command)
  && (command.text === undefined || phone.isString(command.text, phone.MAX_PROMPT_LENGTH)) && command.attachments === undefined;

const startsSubagent = (command: { taskId: string; description: string; prompt: string }) => namesThread(command)
  && isString(command.description, MAX_SUBAGENT_DESCRIPTION) && isString(command.prompt, MAX_PROMPT_LENGTH);

const messagesSubagent = (command: { taskId: string; subagent: string; text: string }) => namesThread(command)
  && isString(command.subagent, MAX_SUBAGENT_DESCRIPTION) && isString(command.text, MAX_PROMPT_LENGTH);

export const runControlCommands = {
  "subagent.start": { fields: { taskId: text, description: text, prompt: text, model: optionalText, engine: optional(isAgentEngine), effort: optional(isAgentEffort) }, at: "thread", agent: startsSubagent },
  "subagent.message": { fields: { taskId: text, subagent: text, text }, at: "thread", agent: messagesSubagent },
  "resource.resume": { fields: { taskId: text }, at: "thread", phone: phone.namesThread },
  "run.cancel": { fields: { taskId: optionalText }, at: "thread", agent: agentThread, phone: phone.namesThread },
  "run.compact": { fields: { taskId: optionalText }, at: "thread", phone: phone.namesThread },
  "question.set-answer": { fields: { taskId: text, runId: text, requestId: text, questionId: text, text }, at: "thread" },
  "question.answer": { fields: { taskId: text, runId: text, requestId: text, questionId: text, text: optionalText }, at: "thread", phone: answers },
  "question.dismiss": { fields: { taskId: text, runId: text, requestId: text, questionId: text }, at: "thread", phone: addressesQuestion },
  "run.decide": { fields: { allow: boolean, taskId: text, runId: text, approvalId: text }, at: "thread", phone: decides },
  "run.stop-process": { fields: { taskId: optionalText, processId: text }, at: "thread", phone: stopsProcess },
  "limit.resume": { fields: { taskId: text }, at: "thread", phone: phone.namesThread },
  "limit.cancel": { fields: { taskId: text }, at: "thread", phone: phone.namesThread },
} satisfies Declarations<RunControlCommand>;

export const reviewCommands = {
  "review.open": { fields: { taskId: optionalText }, at: "thread" },
  "review.close": { fields: {}, at: "thread" },
  "review.set-step": { fields: { step: literals("targets", "base", "commit", "custom") }, at: "thread" },
  "review.start": { fields: { taskId: optionalText, target: isReviewTarget }, at: "thread", phone: phone.namesThread },
} satisfies Declarations<ReviewCommand>;
