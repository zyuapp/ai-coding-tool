import { expandedPatches, workspacePatches } from "../../application/workspace-patches.js";
import { countAttachments } from "../../application/thread-projection.js";
import { frontDock, type WorkspaceState } from "../../application/workspace-state.js";
import type { WorkspaceUpdate } from "../../application/workspace-runtime.js";
import type { Thread } from "../../domain/thread.js";

/** How many updates may be on their way unanswered. Past it the next one waits and carries everything since. */
const MAX_AWAITED = 8;

/** The socket as far as a feed needs it. Its answer to a ping says everything sent before it has arrived. */
type FeedSocket = { readonly readyState: number; readonly OPEN: number; ping(): void };

export function wholeState(snapshot: WorkspaceUpdate): WorkspaceState {
  if (!("state" in snapshot)) throw new Error("The workspace could not be read.");
  return snapshot.state;
}

/** Without the states of the computers this one is paired with, which the other has no use for and which would otherwise nest without end. */
function withoutNested(computers: WorkspaceState["computers"]): WorkspaceState["computers"] {
  return { ...computers, paired: computers.paired.map((computer) => ({ ...computer, state: null })) };
}

/** An update as it is handed to a computer from before {@link ComputerFeed}: every conversation, and text that grew whole. */
export function handedOver(update: WorkspaceUpdate, read: () => WorkspaceState): WorkspaceUpdate {
  if ("state" in update) return { revision: update.revision, state: { ...update.state, computers: withoutNested(update.state.computers) } };
  const patches = update.patches.filter((patch) => patch.path[0] !== "computers");
  return { revision: update.revision, patches: patches.some((patch) => "append" in patch) ? expandedPatches(patches, read()) : patches };
}

const summaries = new WeakMap<Thread, Thread>();

/** A thread as its row needs it, its conversation still to come: what a thread unread from disk already looks like. */
function summarized(thread: Thread): Thread {
  if (!thread.messages.length || thread.historySummary) return thread;
  let held = summaries.get(thread);
  if (!held) {
    const { messages } = thread;
    let last = messages.length - 1;
    while (last > 0 && messages[last]!.withdrawn) last -= 1;
    held = { ...thread, messages: [], historySummary: {
      messageCount: messages.length, attachmentCount: countAttachments(thread), firstMessageAt: messages[0]!.at,
      lastAudibleAt: messages[last]!.withdrawn ? 0 : messages[last]!.at,
    } };
    summaries.set(thread, held);
  }
  return held;
}

/**
 * What one paired computer is sent: the workspace with only the conversations on screen, at once,
 * then the other conversations one at a time while the line is idle. Each update is the difference
 * from what was last sent, read as the line can carry it, so a slow line skips what it could not
 * have shown rather than falling behind.
 *
 * A conversation whose run ended since that computer was last on the line goes with the rest of the
 * change, since a coordinator or Home there reads its last words as it hears of it.
 */
export class ComputerFeed {
  private shown: WorkspaceState | null = null;
  private computers: WorkspaceState["computers"] | null = null;
  private revision = 0;
  private readonly whole = new Set<string>();
  private awaited = 0;
  private moved = false;

  constructor(
    private readonly socket: () => FeedSocket | null,
    private readonly send: (update: WorkspaceUpdate) => void,
    private readonly read: () => WorkspaceState,
    private readonly since: number,
  ) {}

  private get live() {
    const socket = this.socket();
    return socket?.readyState === socket?.OPEN ? socket : null;
  }

  start() {
    this.shown = this.lean(this.read());
    this.send({ revision: this.revision, state: this.shown });
    this.next();
  }

  /** Something moved here. */
  offer() {
    this.moved = true;
    this.next();
  }

  /** Sends what moved now, ahead of an answer that takes it to be there. */
  flush() {
    this.show();
  }

  arrived() {
    this.awaited = Math.max(0, this.awaited - 1);
    this.next();
  }

  /** The line is back, with nothing on its way any more. */
  resume() {
    this.awaited = 0;
    this.offer();
  }

  private next() {
    if (!this.shown || !this.live || this.awaited >= MAX_AWAITED) return;
    if (this.moved && this.show()) return;
    if (this.awaited) return;
    const waiting = this.read().threads.filter((thread) => thread.messages.length && !thread.historySummary && !this.whole.has(thread.id));
    if (!waiting.length) return;
    this.whole.add(waiting.reduce((newest, thread) => thread.rankedAt > newest.rankedAt ? thread : newest).id);
    this.show();
  }

  private show(): boolean {
    const socket = this.live;
    if (!this.shown || !socket) return false;
    this.moved = false;
    const next = this.lean(this.read());
    const patches = workspacePatches(this.shown, next);
    this.shown = next;
    if (!patches.length) return false;
    this.revision += 1;
    this.send({ revision: this.revision, patches });
    this.awaited += 1;
    socket.ping();
    return true;
  }

  private lean(state: WorkspaceState): WorkspaceState {
    const { owner, dock } = frontDock(state);
    for (const id of [state.currentId ?? owner, owner, ...dock.threadTabs]) this.whole.add(id);
    for (const { id, runEndedAt } of state.threads) if (runEndedAt !== undefined && runEndedAt > this.since) this.whole.add(id);
    this.computers ??= withoutNested(state.computers);
    return { ...state, computers: this.computers, threads: state.threads.map((thread) => this.whole.has(thread.id) ? thread : summarized(thread)) };
  }
}
