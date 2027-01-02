import { randomUUID } from "node:crypto";
import { REMOTE_THREAD_READ_TIMEOUT_MS } from "../../contracts/threads.js";
import type { BrowserRead, BrowserReadResult, BrowserWrite, SimulatorRead, SimulatorReadResult, SimulatorWrite, ComputerProjects, ExternalCommand, FindingReport, FindingResult, TerminalRead, TerminalReadResult, ThreadCommandResult, ThreadListQuery, ThreadRequest, ThreadResponse, ThreadSummary, ThreadTranscript, ThreadWaitResult } from "../../contracts/threads.js";
import { CLONE_ANSWER_MS } from "../../contracts/project-port.js";
import type { FindingBridge } from "../tools/automation.mjs";
import type { BrowserBridge } from "../tools/browser.mjs";
import type { CoordinationBridge } from "../tools/coordination.mjs";
import type { SimulatorBridge } from "../tools/simulator.mjs";
import type { SubagentBridge, SubagentStart } from "../tools/subagents.mjs";
import type { TerminalBridge } from "../tools/terminal.mjs";
import type { ThreadBridge } from "../tools/threads.mjs";
import type { CoordinationState, DecisionRequest, MemoryChange, ProposalRequest } from "../../domain/coordination.js";

/** The request union minus the envelope, distributed so each op keeps its own payload. */
type ThreadRequestPayload = ThreadRequest extends infer Request
  ? Request extends unknown
    ? Omit<Request, "type" | "requestId">
    : never
  : never;

type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const REQUEST_TIMEOUT = 10_000;
/** Deleting a worktree commits its loose work and removes the folder, which a large checkout drags out. */
const WORKTREE_DELETE_TIMEOUT = 10 * 60_000;
/** The window gives up on a clone first, so its reason is what the tool hears. */
const CLONE_TOOL_MS = CLONE_ANSWER_MS + 60_000;
/** Typing a long string or reading a busy screen takes the device a while. */
const SIMULATOR_COMMAND_TIMEOUT = 120_000;
/** A wait is answered by the window when the thread settles, so it outlasts an ordinary request. */
const WAIT_SLACK = 10_000;

/** Turns the agent process's one-way port into request/response bridges scoped per thread. */
export class ThreadChannel {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly post: (request: ThreadRequest) => void,
    private readonly timeout = REQUEST_TIMEOUT,
    private readonly remoteTimeout = REMOTE_THREAD_READ_TIMEOUT_MS,
  ) {}

  bridgeFor(taskId: string): ThreadBridge {
    return {
      list: (query: ThreadListQuery) => this.request({ taskId, op: "list", ...query }, query.computer && query.computer !== "this" ? this.remoteTimeout : this.timeout) as Promise<ThreadSummary[]>,
      read: (threadId: string, limit?: number, computer?: string) => this.request({ taskId, op: "read", threadId, ...(limit === undefined ? {} : { limit }), ...(computer === undefined ? {} : { computer }) }, computer === "this" ? this.timeout : this.remoteTimeout) as Promise<ThreadTranscript>,
      projects: (computer?: string) => this.request({ taskId, op: "projects", ...(computer === undefined ? {} : { computer }) }) as Promise<ComputerProjects[]>,
      wait: (threadId: string, timeoutMs: number) => this.request({ taskId, op: "wait", threadId, timeoutMs }, timeoutMs + WAIT_SLACK) as Promise<ThreadWaitResult>,
      command: (command: ExternalCommand, computer?: string, noProject?: true) => this.request(
        { taskId, op: "command", command, ...(computer === undefined ? {} : { computer }), ...(noProject ? { noProject } : {}) },
        command.type === "project.add" && command.clone !== undefined ? CLONE_TOOL_MS : command.type === "worktree.delete" ? WORKTREE_DELETE_TIMEOUT : command.type.startsWith("browser.") ? this.timeout : this.remoteTimeout,
      ) as Promise<ThreadCommandResult>,
    };
  }

  /** The thread is stamped on here, so a run only ever starts a subagent for itself, and messages its own. */
  subagentsFor(taskId: string): SubagentBridge {
    return {
      start: async (subagent: SubagentStart) => {
        const { notice } = await this.request({ taskId, op: "command", command: { type: "subagent.start", taskId, ...subagent } }) as ThreadCommandResult;
        return notice ?? "The subagent started.";
      },
      message: async (subagent: string, text: string) => {
        const { notice } = await this.request({ taskId, op: "command", command: { type: "subagent.message", taskId, subagent, text } }) as ThreadCommandResult;
        return notice ?? "The subagent has your message.";
      },
    };
  }

  /** Scoped the same way: a run reports what it found on the thread it is running as. */
  findingsFor(taskId: string): FindingBridge {
    return {
      notify: (report: FindingReport) => this.request({ taskId, op: "notify", report }) as Promise<FindingResult>,
      nothingToReport: (checked: string) => this.request({ taskId, op: "nothing-to-report", checked }) as Promise<FindingResult>,
    };
  }

  /** Scoped the same way: a thread only ever speaks for itself to its coordinator and the user. */
  coordinationFor(taskId: string): CoordinationBridge {
    return {
      report: (state: CoordinationState, summary: string) => this.request({ taskId, op: "report", state, summary }) as Promise<FindingResult>,
      decide: (request: DecisionRequest) => this.request({ taskId, op: "decision", request }) as Promise<FindingResult>,
      answer: (decisionId: string, answer: string) => this.request({ taskId, op: "answer", decisionId, answer }, this.remoteTimeout) as Promise<{ note: string }>,
      resolve: (threadId: string) => this.request({ taskId, op: "resolve", threadId }, this.remoteTimeout) as Promise<{ note: string }>,
      remember: (change: MemoryChange) => this.request({ taskId, op: "memory", change }) as Promise<{ note: string }>,
      propose: (proposals: ProposalRequest[]) => this.request({ taskId, op: "propose", proposals }) as Promise<{ note: string }>,
    };
  }

  /** The thread is stamped on here, so no browser tool can drive the panel as anything but itself. */
  browserFor(taskId: string): BrowserBridge {
    return {
      command: async (write: BrowserWrite) => {
        await this.request({ taskId, op: "command", command: { ...write, taskId } as ExternalCommand });
      },
      read: (read: BrowserRead) => this.request(
        { taskId, op: "browser", read },
        read.op === "snapshot" || read.op === "screenshot" || read.op === "wait" ? read.timeoutMs + WAIT_SLACK : this.timeout,
      ) as Promise<BrowserReadResult>,
    };
  }

  /** The thread is stamped on here, so a run only ever drives the device its own dock shows. */
  simulatorFor(taskId: string): SimulatorBridge {
    return {
      command: async (write: SimulatorWrite) => {
        await this.request({ taskId, op: "command", command: { ...write, taskId } as ExternalCommand }, SIMULATOR_COMMAND_TIMEOUT);
      },
      read: (read: SimulatorRead) => this.request(
        { taskId, op: "simulator", read },
        read.op === "status" ? read.timeoutMs + WAIT_SLACK : SIMULATOR_COMMAND_TIMEOUT,
      ) as Promise<SimulatorReadResult>,
    };
  }

  /** The thread is stamped on here, so an unnamed read resolves to that thread's own terminal. */
  terminalFor(taskId: string): TerminalBridge {
    return {
      read: (read: TerminalRead) => this.request({ taskId, op: "terminal", read }) as Promise<TerminalReadResult>,
    };
  }

  settle(response: ThreadResponse) {
    const pending = this.pending.get(response.requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(response.requestId);
    if (response.ok) pending.resolve(response.result);
    else pending.reject(new Error(response.message));
    return true;
  }

  /** A lost response has to surface as a tool error; a hung tool call reports nothing at all. */
  private request(payload: ThreadRequestPayload, timeout = this.timeout) {
    const requestId = randomUUID();
    const op = payload.op;
    let resolveRequest!: (result: unknown) => void;
    let rejectRequest!: (error: Error) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    const timer = setTimeout(() => {
      this.pending.delete(requestId);
      rejectRequest(new Error(`AICodingTool did not answer the thread "${op}" request within ${timeout}ms.`));
    }, timeout);
    this.pending.set(requestId, { resolve: resolveRequest, reject: rejectRequest, timer });
    try {
      this.post({ type: "thread.request", requestId, ...payload } as ThreadRequest);
    } catch (error) {
      clearTimeout(timer);
      this.pending.delete(requestId);
      rejectRequest(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }
}
