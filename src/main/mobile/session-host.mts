import { randomUUID } from "node:crypto";
import type { MobileCommand, MobileQuery, MobileRequest, MobileResponse, MobileView } from "../../contracts/mobile.js";

/** Shorter than a phone's own patience, so a lost answer comes back as a refusal rather than a hang. */
const MOBILE_REQUEST_TIMEOUT = 8_000;
/** A recording may take its computer two minutes to write down, and loading the speech model first. */
const MOBILE_TRANSCRIBE_TIMEOUT = 130_000;
/** Codex starts a server to list its skills, which may take the whole twenty seconds it is given, and GitHub answers when it does. */
const SLOW_QUERIES: ReadonlySet<MobileQuery["kind"]> = new Set(["commands", "pull-request", "attachment", "file", "page", "simulator", "simulators"]);
const MOBILE_SLOW_TIMEOUT = 22_000;

type Pending = {
  settle: (response: MobileResponse) => void;
  timer: ReturnType<typeof setTimeout>;
};

type MobileRelayHost = {
  /** Hands one request to the window. False when there is no window to hand it to. */
  send(request: MobileRequest): boolean;
};

function isView(value: unknown): value is MobileView {
  if (!value || typeof value !== "object") return false;
  const view = value as Record<string, unknown>;
  return Array.isArray(view.groups) && (view.thread === null || (Boolean(view.thread) && typeof view.thread === "object"));
}

/**
 * The window holds workspace state, so a phone's command is relayed to it and its answer comes back
 * here, the way the agent's thread requests already travel. Nothing is answered in this process: a
 * request the window never answers times out rather than being quietly dropped, because a phone
 * waiting on an acknowledgement it will never get looks the same as a Mac that has stopped working.
 */
export class MobileRelay {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly host: MobileRelayHost, private readonly patience = MOBILE_REQUEST_TIMEOUT, private readonly transcribePatience = MOBILE_TRANSCRIBE_TIMEOUT, private readonly slowPatience = MOBILE_SLOW_TIMEOUT) {}

  async snapshot(sessionId: string): Promise<MobileView> {
    const response = await this.ask({ type: "mobile.request", requestId: randomUUID(), sessionId, op: "snapshot" });
    if (!response.ok) throw new Error(response.message);
    if (!isView(response.result)) throw new Error("Your computer sent a view this phone could not read.");
    return response.result;
  }

  async command(sessionId: string, command: MobileCommand): Promise<void> {
    const response = await this.ask({ type: "mobile.request", requestId: randomUUID(), sessionId, op: "command", command });
    if (!response.ok) throw new Error(response.message);
  }

  /** The window's own answer, passed through as it came: what a read returns is the phone's to draw. */
  async query(sessionId: string, query: MobileQuery): Promise<unknown> {
    const response = await this.ask({ type: "mobile.request", requestId: randomUUID(), sessionId, op: "query", query }, query.kind === "transcribe" ? this.transcribePatience : SLOW_QUERIES.has(query.kind) ? this.slowPatience : this.patience);
    if (!response.ok) throw new Error(response.message);
    return response.result;
  }

  /** The window's answer to one request. An answer to nothing pending is a late one, and is dropped. */
  answer(response: MobileResponse) {
    const pending = this.pending.get(response.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.requestId);
    pending.settle(response);
  }

  /** Every waiting request gives up at once, which is what a window that has gone means for all of them. */
  failAll(message: string) {
    for (const [requestId, pending] of [...this.pending]) {
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.settle({ type: "mobile.response", requestId, ok: false, message });
    }
  }

  private ask(request: MobileRequest, patience = this.patience): Promise<MobileResponse> {
    return new Promise<MobileResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        resolve({ type: "mobile.response", requestId: request.requestId, ok: false, message: "Your computer did not answer in time. Try again." });
      }, patience);
      timer.unref?.();
      this.pending.set(request.requestId, { settle: resolve, timer });
      if (this.host.send({ ...request, answerBy: Date.now() + patience })) return;
      this.answer({ type: "mobile.response", requestId: request.requestId, ok: false, message: "The AI Coding Tool window is not open on your computer." });
    });
  }
}
