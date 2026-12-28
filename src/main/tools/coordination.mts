import { z } from "zod";
import { COORDINATION_STATES, distinctLabels, MAX_ANSWER, MAX_DECISION_CONTEXT, MAX_MEMORY_NOTE, MAX_MEMORY_NOTE_ID, MAX_OPTION_DESCRIPTION, MAX_OPTION_LABEL, MAX_OPTIONS, MAX_PROPOSAL_TITLE, MAX_PROPOSALS, MAX_PURPOSE, MAX_QUESTION, MAX_SUMMARY } from "../../domain/coordination.js";
import type { CoordinationRole, CoordinationState, DecisionRequest, MemoryChange, ProposalRequest } from "../../domain/coordination.js";
import { MAX_ID_LENGTH, type RunOperation } from "../../contracts/ipc.js";
import type { FindingResult } from "../../contracts/threads.js";
import { coordinationInstructions } from "./coordination-instructions.mjs";
import { bindTools, defineTool, type ToolDefinition } from "./tool-definition.mjs";
import type { ToolServer } from "./tool-server.mjs";
import { COORDINATOR_START_INPUT, newThreadFields } from "./threads.mjs";

const COORDINATION_SERVER_NAME = "aicodingtool-coordination";

/** What a thread working under a coordinator, or the coordinator itself, says for itself, answered by the window that keeps it. */
export type CoordinationBridge = {
  report(state: CoordinationState, summary: string): Promise<FindingResult>;
  decide(request: DecisionRequest): Promise<FindingResult>;
  /** A coordinator answering a decision one of its threads, or it, raised. It rejects with what to tell the coordinator when it cannot. */
  answer(decisionId: string, answer: string): Promise<{ note: string }>;
  /** A coordinator filing one of its threads away. It rejects with what to tell the coordinator when it cannot. */
  resolve(threadId: string): Promise<{ note: string }>;
  /** A coordinator's own memory. It rejects with what to tell the coordinator when the change cannot be made. */
  remember(change: MemoryChange): Promise<{ note: string }>;
  /** A coordinator's suggested threads, kept for the user to start. It rejects with what to tell the coordinator when none could be. */
  propose(proposals: ProposalRequest[]): Promise<{ note: string }>;
};

async function report(work: () => Promise<{ note: string }>, failure = "Coordination error: ") {
  try {
    return { content: [{ type: "text" as const, text: (await work()).note }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `${failure}${error instanceof Error ? error.message : String(error)}` }], isError: true };
  }
}

/** A refused memory change or suggestion already says what to do instead, so it is answered in its own words. */
function answered(work: () => Promise<{ note: string }>) {
  return report(work, "");
}

const REPORT_STATUS = defineTool({
  name: "report_status",
  description: "Tell the coordinator this thread works under where your work stands. Call it before you end the turn in which you finish, get blocked, or fail: your closing message is not a report. The coordinator hears it when your turn ends. A done report names what you delivered: the pull request URL, the commits, or the report.",
  input: {
    state: z.enum(COORDINATION_STATES).describe("working, blocked, done, or failed."),
    summary: z.string().trim().min(1).max(MAX_SUMMARY).describe("One or two sentences: the outcome, or what stops you."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => report(() => bridge.report(args.state, args.summary)),
});

/**
 * A blank question or label, or a label two options share, is refused here, on its own field, as the window would refuse it unnamed;
 * a blank context or description is trimmed to nothing and left out.
 */
const RAISE_DECISION = defineTool({
  name: "raise_decision",
  description: "Raise a choice that is not yours to make: one the user left open, or that changes scope, is destructive, costs money or is hard to undo. Make any other yourself and say what you chose. A thread's own coordinator sees it first and answers it or puts it to the user; a coordinator's goes straight to the user. The answer arrives in this thread as a message. Offer the options you see with your recommendation, then end your turn if you cannot go on without the answer.",
  input: {
    question: z.string().trim().min(1).max(MAX_QUESTION).describe("The decision, as one question."),
    context: z.string().trim().max(MAX_DECISION_CONTEXT).optional().describe("What it takes to decide, in a sentence or two, including the consequences either way."),
    options: z.array(z.object({
      label: z.string().trim().min(1).max(MAX_OPTION_LABEL),
      description: z.string().trim().max(MAX_OPTION_DESCRIPTION).optional(),
      recommended: z.boolean().optional(),
    })).max(MAX_OPTIONS).refine(distinctLabels, "Give each option its own label.").describe("The choices, each with a short label of its own and what it means. Mark the one you recommend."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => report(() => bridge.decide({
    question: args.question,
    ...(args.context ? { context: args.context } : {}),
    options: args.options.map((option) => ({
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
      ...(option.recommended ? { recommended: true as const } : {}),
    })),
  })),
});

const ANSWER_DECISION = defineTool({
  name: "answer_decision",
  description: "Answer a decision one of your threads raised, by its ID. Your answer reaches that thread at once, and it carries on. Answer when what the user told you, your memory, the thread's brief, the project's instructions or the code settles it, or when nothing does and a sensible choice is easy to change later. Also use it to pass on what the user answers in your chat, and to close a decision of your own they answer there.",
  input: {
    decisionId: z.string().trim().min(1).max(MAX_ID_LENGTH).describe("The decision's ID, in brackets beside the question in the list of your threads."),
    answer: z.string().trim().min(1).max(MAX_ANSWER).describe("The answer, with what settles it."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.answer(args.decisionId, args.answer)),
});

const RESOLVE_THREAD = defineTool({
  name: "resolve_thread",
  description: "File one of your threads away once nothing is left for it: what it delivered has landed, or you dealt with what stopped it. Its worktree is deleted with it once everything there has landed, so start a new thread for more work instead of messaging it.",
  input: {
    threadId: z.string().trim().min(1).max(MAX_ID_LENGTH).describe("The thread's ID."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.resolve(args.threadId)),
});

/** A blank note is refused here, on its own field, as the window would refuse it unnamed. */
const REMEMBER = defineTool({
  name: "remember",
  description: "Save a note to your memory: something the user asked you to remember, or how they want you to work. You and every thread you start from now on read it. Pass noteId to change a note you already have, when a new one replaces or contradicts it.",
  input: {
    text: z.string().trim().min(1).max(MAX_MEMORY_NOTE).describe("The note, in one or two sentences."),
    noteId: z.string().trim().min(1).max(MAX_MEMORY_NOTE_ID).optional().describe("The ID of the note this replaces, such as n3. Omit to save a new one."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.remember(args.noteId ? { kind: "edit", noteId: args.noteId, text: args.text } : { kind: "remember", text: args.text })),
});

const FORGET = defineTool({
  name: "forget",
  description: "Drop a note from your memory when the user asks you to forget it or it no longer holds.",
  input: {
    noteId: z.string().trim().min(1).max(MAX_MEMORY_NOTE_ID).describe("The note's ID, such as n3."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.remember({ kind: "forget", noteId: args.noteId })),
});

const SET_PURPOSE = defineTool({
  name: "set_purpose",
  description: "Set what this coordinator is for, in the user's words, when they say what its purpose or goal is. Pass null to clear it.",
  input: {
    purpose: z.string().max(MAX_PURPOSE).nullable().describe("One line, or null to clear it."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.remember({ kind: "purpose", purpose: args.purpose })),
});

const PROPOSE_THREADS = defineTool({
  name: "propose_threads",
  description: "Suggest threads for the user to start, rather than starting them. Each takes what start_thread takes, brief included, and must have a title. Nothing starts until the user starts it; you hear from each one they start once it ends a turn.",
  input: {
    threads: z.array(z.object({
      ...COORDINATOR_START_INPUT,
      /** Every suggestion is labelled for the user, and the thread started from it keeps the label as its name. */
      title: z.string().trim().min(1).max(MAX_PROPOSAL_TITLE).describe("A few words naming what the thread does, which label the suggestion for the user and name the thread once it starts."),
    })).min(1).max(MAX_PROPOSALS).describe("The threads to suggest, one per piece of work."),
  },
  readOnly: false,
  run: (bridge: CoordinationBridge, args) => answered(() => bridge.propose(args.threads.map((thread) => ({
    ...newThreadFields(thread),
    title: thread.title,
    prompt: thread.prompt,
    ...(thread.computer ? { computer: thread.computer } : {}),
  })))),
});

/**
 * A coordinator reports to no one, so it raises decisions and answers its threads', files them away,
 * keeps its memory, and suggests threads. Home serves every purpose, so it has none to set.
 */
const ROLE_TOOLS: Readonly<Record<CoordinationRole, readonly ToolDefinition<CoordinationBridge>[]>> = {
  coordinator: [RAISE_DECISION, ANSWER_DECISION, RESOLVE_THREAD, REMEMBER, FORGET, SET_PURPOSE, PROPOSE_THREADS],
  home: [RAISE_DECISION, ANSWER_DECISION, RESOLVE_THREAD, REMEMBER, FORGET, PROPOSE_THREADS],
  member: [REPORT_STATUS, RAISE_DECISION],
};

export function coordinationTools(bridge: CoordinationBridge, role: CoordinationRole) {
  return bindTools(bridge, ROLE_TOOLS[role]);
}

export const COORDINATION_SERVER: ToolServer<{ coordination?: CoordinationBridge; coordinationRole?: CoordinationRole; operation?: RunOperation }> = {
  name: COORDINATION_SERVER_NAME,
  definitions: [REPORT_STATUS, RAISE_DECISION, ANSWER_DECISION, RESOLVE_THREAD, REMEMBER, FORGET, SET_PURPOSE, PROPOSE_THREADS],
  /** A thread speaking for itself to its coordinator and the user reaches nothing but the app. */
  grants: "all",
  serve: (run) => run.coordination && run.coordinationRole && run.operation?.type !== "review" ? coordinationTools(run.coordination, run.coordinationRole) : undefined,
  /** A coordination role is told how to work whether or not its tools are offered. */
  brief: (_offers, dialect, run) => coordinationInstructions(run.coordinationRole, run, dialect),
};
