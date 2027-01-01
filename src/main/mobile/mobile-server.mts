import { COMPUTER_CAPABILITIES, REMOTE_UNSUPPORTED, supportsComputerCommand, supportsComputerQuery } from "../../contracts/computer-capabilities.js";
import type { AppCommand } from "../../contracts/commands.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  LEAN_PHONE_PROTOCOL_VERSION,
  MOBILE_PROTOCOL_VERSION,
  OLDEST_PHONE_PROTOCOL_VERSION,
  type MobileClientMessage,
  type MobileUploadMessage,
  type MobileCommand,
  type MobileErrorCode,
  type MobilePairRequest,
  type MobileResumeRequest,
  type MobileQuery,
  type MobileQueryRequest,
  type MobileServerMessage,
  type MobileView,
} from "../../contracts/mobile.js";
import {
  MAX_PENDING_SOCKETS,
  MAX_SESSIONS_PER_DEVICE,
  MOBILE_APP_PATH,
  MOBILE_BUFFER_BYTES,
  MOBILE_DEAD_AFTER_MS,
  MOBILE_EVENT_BUFFER,
  MOBILE_PING_INTERVAL_MS,
  type MobileServerStatus,
  type MobileSession,
  type MobileSessionView,
} from "../../domain/mobile.js";
import { MOBILE_HEALTH_PATH, MOBILE_HEALTH_RESPONSE, MOBILE_INSTANCE, MOBILE_INSTANCE_HEADER } from "./addresses.mjs";
import type { PairingStore } from "./pairing.mjs";
import { ComputerFeed, handedOver, wholeState } from "./computer-feed.mjs";
import { MOBILE_WHOLE_ANSWER, PhoneLine } from "./phone-line.mjs";
import { forwardedHost, forwardedScheme, listen, readClientMessage, PhoneUpload, rejectedComputerRequest, rejectedPhoneRequest, sourceOf } from "./socket-requests.mjs";
import type { ThreadNotice } from "../../contracts/ipc.js";
import { COMPUTER_TRANSFER_TIMEOUT_MS, MAX_COMPUTER_MESSAGE_BYTES, type ComputerQuery, type ComputerResumeRequest, type ComputerServerMessage } from "../../contracts/computers.js";
import { isComputerTransfer, type ComputerClientMessage } from "../../application/computer-requests.js";
import type { WorkspaceInput } from "../../application/workspace-reducer.js";
import type { WorkspaceCommandResult } from "../../contracts/workspace-result.js";
import type { WorkspaceUpdate } from "../../application/workspace-runtime.js";
import type { WorkspaceState } from "../../application/workspace-state.js";
import { stringifyWorkspaceJson } from "../../application/workspace-json.js";
import { MOBILE_VOCABULARY } from "../../application/mobile-projection.js";
import type { PairedDeviceKind } from "../../domain/mobile.js";

/** Where the phone app talks. Pairing happens on the same socket, as its first message. */
const SOCKET_PATH = `${MOBILE_APP_PATH}/socket`;
/** Where another computer talks, in the window's own inputs rather than the phone's. */
export const WORKSPACE_SOCKET_PATH = `${MOBILE_APP_PATH}/workspace`;

/** How long a socket that has said nothing is given to name itself before it is shown the door. */
const AUTH_DEADLINE_MS = 10_000;
/** How long a dropped session waits to be resumed before its buffer is thrown away. */
const SESSION_GRACE_MS = 5 * 60 * 1_000;
/** The shared socket also carries a computer's complete attachment send. */
const MAX_SOCKET_MESSAGE = MAX_COMPUTER_MESSAGE_BYTES;
/** How many settled request IDs a device remembers. Comfortably more than a phone's own outbox holds. */
const MAX_HANDLED_REQUESTS = 256;
/** How many of a device's commands may be waiting on the window at once. */
const MAX_COMMANDS_IN_FLIGHT = 64;
/** How many of a session's reads may be waiting on the window at once. A review asks for a few files, not a tree. */
const MAX_QUERIES_IN_FLIGHT = 8;
/**
 * How long a hung-up socket is given to answer the close handshake. A client that never answers
 * would otherwise keep delivering messages for `ws`'s own half-minute, so it is cut instead.
 */
const CLOSE_GRACE_MS = 250;
/** How long past a ping a computer is given to answer it before the user is no longer taken to be there. */
const PONG_GRACE_MS = 5_000;
/**
 * What a phone is sent is deflated as one stream, so a list or transcript much like one it was sent
 * before costs next to nothing the second time.
 */
const PHONE_COMPRESSION = { threshold: 64 };
/** What a phone is told when it sends something the server cannot read, instead of being hung up on. */
const PHONE_UNREADABLE = "Your computer could not read that request.";

/** Nothing this server answers is meant to be sniffed, framed or referred from. */
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

/** How a command ended, kept so a resend is answered rather than run a second time, with what it named. */
type AckOutcome = WorkspaceCommandResult;

/** One outbound message, kept as the text it was sent as so replaying it costs nothing. */
type Buffered = { sequence: number; text: string };


type Session = MobileSession & {
  deviceName: string;
  socket: WebSocket | null;
  /** The connection under {@link socket}, whose count of bytes read tells a long upload from a dead line. */
  wire: { bytesRead: number } | null;
  /** {@link wire}'s count when it was last looked at. */
  bytesRead: number;
  /** What a phone is sent and what it holds. Null for a computer. */
  line: PhoneLine | null;
  /** What a computer that takes it lean is sent. Null for a phone and for an older computer. */
  feed: ComputerFeed | null;
  /** What a phone is part-way through sending. */
  upload: PhoneUpload;
  /** The protocol a phone speaks. */
  version: number;
  /** A computer's recent outbound messages, newest last, so one that dropped is given only what it missed. */
  buffer: Buffered[];
  /** What {@link buffer} costs, so a long run's patches cannot grow it without bound. */
  bufferBytes: number;
  /** Whether the view a session opens or resumes with is still being asked for. */
  awaitingSnapshot: boolean;
  /** When an offline session stops being worth keeping. Null while a socket is attached. */
  expiresAt: number | null;
  /** Reads waiting on the window. A read is never resent, so nothing about it is remembered once answered. */
  queries: number;
  /** Upload announcements and attachment requests still being handled or written to the socket. */
  transfers: Map<string, number>;
  /** Whether a computer last said the user is at it. False whenever its line is down. */
  present: boolean;
};

/** What a computer says of itself as it opens the line, beside what a phone says. */
type Greeting = Pick<ComputerResumeRequest, "lean">;

/** Every server message but the sequence the session stamps on it as it goes out. */
type Unsequenced<T> = T extends unknown ? Omit<T, "sequence"> : never;
type OutboundMessage = Unsequenced<MobileServerMessage> | Unsequenced<ComputerServerMessage>;

/** The workspace as another computer reads and drives it: whole, and in the window's own inputs. */
export type WorkspaceHooks = {
  /** What this computer calls itself to the computers it hands the workspace to. Absent, it stays what they paired it as. */
  name?: () => string;
  snapshot: () => WorkspaceUpdate;
  subscribe: (listener: (update: WorkspaceUpdate) => void) => () => void;
  input: (inputs: WorkspaceInput[]) => Promise<WorkspaceCommandResult & { revision: number }>;
  query: (query: ComputerQuery) => Promise<unknown>;
};

type MobileServerOptions = {
  devices: PairingStore;
  port: number;
  /** The origins a browser may open a socket from, which move as Tailscale and the LAN bind come and go. */
  allowedOrigins: () => string[];
  snapshot: (sessionId: string) => Promise<MobileView>;
  command: (sessionId: string, command: MobileCommand) => Promise<void>;
  /** Answers one read with whatever the window returns, which is the phone's to draw. */
  query: (sessionId: string, query: MobileQuery) => Promise<unknown>;
  /** Something a phone did changed what settings should say. */
  onChange: () => void;
  /** What another computer is handed. Absent on a host that takes no computers. */
  workspace?: WorkspaceHooks;
  /** How long a dropped session is held for its phone. A test shortens it rather than wait five minutes. */
  sessionGraceMs?: number;
};

/**
 * The local server a phone reaches. It trades pairing codes for tokens and
 * holds one socket per phone. Nothing here decides anything about the workspace: a command is
 * relayed to the window and acknowledged with what the window said.
 *
 * Sessions outlive their sockets. Every message a session sends is numbered, so a device that loses
 * the line resumes by naming the last number it saw. A computer is handed the messages after it, and
 * a phone what moved since the view it held then. One whose place is no longer known pays for a fresh
 * snapshot instead. What a device has already run is remembered against the device rather than its
 * session, so losing its place still does not run a resent command twice.
 */
export class MobileServer {
  private readonly sessions = new Map<string, Session>();
  /** Each phone's last session once its grace ran out, so it still resumes from the view it kept. */
  private readonly parted = new Map<string, Session>();
  /**
   * Which running server this is. What a device has run is remembered only as long as the server
   * runs, so a device that finds a new one does not send it what the old one may have run already.
   * An edit is the exception: its outcome is stored with the device, so it is safe to send again.
   */
  private instance = randomUUID();
  /** Per device: every request ID it has sent, and what came of it. Null while one is in flight. */
  private readonly handled = new Map<string, Map<string, AckOutcome | null>>();
  private http: Server | null = null;
  private sockets: Record<PairedDeviceKind, WebSocketServer> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private listening: number | null = null;
  private failure: string | null = null;
  /** Sockets that have connected but not yet said who they are. */
  private pending = 0;
  private stopWorkspace: (() => void) | null = null;

  constructor(private readonly options: MobileServerOptions) {}

  private readonly workspaceState = (): WorkspaceState => wholeState(this.options.workspace!.snapshot());

  get port(): number | null {
    return this.listening;
  }

  get status(): MobileServerStatus {
    if (this.failure) return "error";
    return this.listening === null ? "off" : "listening";
  }

  get error(): string | null {
    return this.failure;
  }

  sessionViews(): MobileSessionView[] {
    return [...this.sessions.values()].map(({ id, kind, deviceId, deviceName, startedAt, lastSeenAt, sequence, connection }) =>
      ({ id, kind, deviceId, deviceName, startedAt, lastSeenAt, sequence, connection }));
  }

  async start(host: string): Promise<void> {
    if (this.http) return;
    this.failure = null;
    this.instance = randomUUID();
    const server = createServer((request, response) => {
      this.serve(request, response).catch(() => {
        if (!response.headersSent) plain(response, 500, "Something went wrong.");
        response.end();
      });
    });
    server.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
    this.http = server;
    this.sockets = {
      phone: new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_MESSAGE, perMessageDeflate: PHONE_COMPRESSION }),
      computer: new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_MESSAGE, perMessageDeflate: PHONE_COMPRESSION }),
    };
    try {
      this.listening = await listen(server, host, this.options.port);
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      await this.stop();
      throw error;
    }
    /**
     * Once the port is up an error is mostly a connection the server shrugs off, and with no one
     * listening for it would take the whole app down. One that cost the port is a server gone, which
     * is reported as a failure for the host to start again.
     */
    server.on("error", (error) => {
      console.error("The phone bridge server failed:", error);
      if (this.http !== server || server.listening) return;
      this.failure = error.message;
      this.options.onChange();
    });
    this.heartbeat = setInterval(() => this.tick(), MOBILE_PING_INTERVAL_MS);
    this.heartbeat.unref?.();
    this.stopWorkspace = this.options.workspace?.subscribe((update) => {
      let handed: WorkspaceUpdate | null = null;
      for (const session of this.sessions.values()) {
        if (session.kind !== "computer" || session.awaitingSnapshot) continue;
        if (session.feed) session.feed.offer();
        else this.emit(session, { kind: "workspace", update: handed ??= handedOver(update, this.workspaceState) });
      }
    }) ?? null;
  }

  /**
   * A notice this workspace raised, handed to the computers on the line the user is at, or to every one,
   * which puts it on its own desktop. Answers whether any took it. One that has missed a ping may have
   * gone to sleep since it said the user is there, and does not count.
   */
  notice(notice: ThreadNotice, to: "attended" | "all"): boolean {
    const taking = [...this.sessions.values()].filter((session) => session.kind === "computer" && !session.awaitingSnapshot
      && (to === "all" || session.present && Date.now() - session.lastSeenAt < MOBILE_PING_INTERVAL_MS + PONG_GRACE_MS));
    for (const session of taking) this.emit(session, { kind: "notice", notice });
    return taking.length > 0;
  }

  /** What this computer now calls itself, told to every computer on the line. */
  announceName() {
    for (const session of this.sessions.values()) this.sendName(session);
  }

  private sendCapabilities(session: Session) {
    if (session.kind === "computer") this.emit(session, { kind: "capabilities", capabilities: COMPUTER_CAPABILITIES, instance: this.instance });
  }

  private sendName(session: Session) {
    const name = this.options.workspace?.name?.();
    if (session.kind === "computer" && name) this.emit(session, { kind: "name", name });
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.stopWorkspace?.();
    this.stopWorkspace = null;
    for (const session of this.sessions.values()) hangUp(session.socket, 1001, "The bridge was turned off.");
    this.sessions.clear();
    this.parted.clear();
    this.handled.clear();
    for (const sockets of this.sockets ? Object.values(this.sockets) : []) {
      for (const socket of sockets.clients) hangUp(socket, 1001, "The bridge was turned off.");
      sockets.close();
    }
    this.sockets = null;
    const server = this.http;
    this.http = null;
    this.listening = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /** What this computer calls itself, for the phone's list of computers. */
  private computerName(): { computer?: string } {
    const name = this.options.workspace?.name?.();
    return name ? { computer: name } : {};
  }

  /** The phone a session belongs to, or undefined once the session is gone. */
  deviceOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.deviceId;
  }

  /** What one phone's session should see moved. An offline session is told too, and is sent it when it resumes. */
  publish(view: () => MobileView, sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session?.line) return;
    session.awaitingSnapshot = false;
    session.line.offer(view);
  }

  /** A revoked phone loses its session with its token, mid-conversation if that is where it is. */
  dropDevice(deviceId: string) {
    for (const session of [...this.sessions.values()]) {
      if (session.deviceId !== deviceId) continue;
      this.forget(session);
      hangUp(session.socket, 4003, session.kind === "computer" ? "This computer was unpaired." : "This phone was unpaired.");
    }
    this.parted.delete(deviceId);
    this.handled.delete(deviceId);
  }

  /**
   * A session the server no longer holds, whose socket may still be delivering messages. What its
   * device has already run is kept: a phone that sleeps past the session's grace wakes with the same
   * outbox, and would otherwise run every command whose acknowledgement it never read a second time.
   */
  private forget(session: Session) {
    this.sessions.delete(session.id);
  }

  private emit(session: Session, message: OutboundMessage, sent?: () => void) {
    session.sequence += 1;
    const text = stringifyWorkspaceJson({ ...message, sequence: session.sequence });
    if (session.line) return write(session.socket, text, sent);
    session.buffer.push({ sequence: session.sequence, text });
    session.bufferBytes += text.length;
    while (session.buffer.length > MOBILE_EVENT_BUFFER || (session.bufferBytes > MOBILE_BUFFER_BYTES && session.buffer.length > 1)) {
      const dropped = session.buffer.shift();
      if (!dropped) break;
      session.bufferBytes -= dropped.text.length;
    }
    write(session.socket, text, sent);
  }

  /** `since` is when the device was last on the line, as far as anyone knows. */
  private openSession(request: Greeting, kind: PairedDeviceKind, deviceId: string, deviceName: string, at: number, since = at): Session {
    const session: Session = {
      id: randomUUID(),
      kind,
      deviceId,
      deviceName,
      startedAt: at,
      lastSeenAt: at,
      sequence: 0,
      connection: "live",
      socket: null,
      wire: null,
      bytesRead: 0,
      line: null,
      feed: null,
      upload: new PhoneUpload(MAX_SOCKET_MESSAGE),
      version: 0,
      buffer: [],
      bufferBytes: 0,
      awaitingSnapshot: true,
      expiresAt: null,
      queries: 0,
      transfers: new Map(),
      present: false,
    };
    if (kind === "phone") session.line = this.phoneLine(session);
    else if (request.lean) session.feed = new ComputerFeed(() => session.socket, (update) => this.emit(session, { kind: "workspace", ...("state" in update ? { sessionId: session.id } : {}), update }), this.workspaceState, since);
    this.sessions.set(session.id, session);
    if (!this.handled.has(deviceId)) this.handled.set(deviceId, new Map());
    const held = [...this.sessions.values()].filter((entry) => entry.deviceId === deviceId);
    for (const stale of held.slice(0, Math.max(0, held.length - MAX_SESSIONS_PER_DEVICE))) {
      this.forget(stale);
      hangUp(stale.socket, 4002, "This phone connected again.");
    }
    /**
     * A phone that opens a session has given up on the ones it dropped: it resumes the one it names,
     * and here that failed. Kept, they would be published to, and keep the computer awake, until they expire.
     */
    if (kind === "phone") {
      for (const dropped of held) if (dropped !== session && dropped.kind === "phone" && !dropped.socket) this.forget(dropped);
    }
    return session;
  }

  private phoneLine(session: Session): PhoneLine {
    return new PhoneLine({
      open: () => session.socket?.readyState === WebSocket.OPEN,
      lean: () => session.version >= LEAN_PHONE_PROTOCOL_VERSION,
      view: (update) => {
        this.emit(session, "patch" in update
          ? { kind: "patch", patch: update.patch }
          : { kind: "snapshot", sessionId: session.id, view: update.view, instance: this.instance, vocabulary: MOBILE_VOCABULARY, ...this.computerName(), push: true, protocol: MOBILE_PROTOCOL_VERSION });
        return session.sequence;
      },
      part: (part) => this.emit(session, { kind: "part", ...part }),
      mark: () => {
        session.socket?.ping(String(session.sequence));
        return session.sequence;
      },
    });
  }

  /** One socket per session: a phone that opens a second one takes the session, and the first is closed. */
  private attach(session: Session, socket: WebSocket, wire: Session["wire"], version: number) {
    if (session.socket && session.socket !== socket) hangUp(session.socket, 4002, "This phone connected again.");
    session.socket = socket;
    session.wire = wire;
    session.bytesRead = wire?.bytesRead ?? 0;
    session.version = version;
    session.transfers.clear();
    session.present = false;
    session.connection = "live";
    session.expiresAt = null;
    session.lastSeenAt = Date.now();
    socket.on("close", () => {
      if (session.socket !== socket) return;
      session.socket = null;
      session.wire = null;
      session.transfers.clear();
      session.present = false;
      session.connection = "offline";
      session.expiresAt = Date.now() + (this.options.sessionGraceMs ?? SESSION_GRACE_MS);
      /** With the line to the computer that was looking gone, nothing here is being watched. */
      if (session.kind !== "computer") return this.options.onChange();
      this.options.devices.markSeen(session.deviceId, session.lastSeenAt);
      void this.options.workspace?.input([{ type: "view.set-focused", focused: false }]).catch(() => undefined);
      this.options.onChange();
    });
  }

  private async sendSnapshot(session: Session) {
    try {
      if (session.kind === "computer") {
        const workspace = this.options.workspace;
        if (!workspace) throw new Error("This computer takes no other computers.");
        session.awaitingSnapshot = false;
        if (session.feed) return session.feed.start();
        return this.emit(session, { kind: "workspace", sessionId: session.id, update: handedOver(workspace.snapshot(), this.workspaceState) });
      }
      /** The window publishes the view it answers with, so it is usually handed over before the answer is read. */
      const view = await this.options.snapshot(session.id);
      if (session.awaitingSnapshot) this.publish(() => view, session.id);
    } catch (error) {
      /**
       * A session with no view to patch is no session. The phone hears why, is hung up on, and
       * redials on its backoff into a fresh session that asks for the view again.
       */
      const message = error instanceof Error ? error.message : String(error);
      this.emit(session, { kind: "error", code: "internal", message });
      this.forget(session);
      hangUp(session.socket, 1011, session.kind === "computer" ? message : "The view could not be read.");
      this.options.onChange();
    }
  }

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const sockets = this.sockets;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const kind: PairedDeviceKind | null = url.pathname === SOCKET_PATH ? "phone" : url.pathname === WORKSPACE_SOCKET_PATH && this.options.workspace ? "computer" : null;
    if (!sockets || !kind) return refuseUpgrade(socket, "400 Bad Request");
    if (!this.originAllowed(request)) return refuseUpgrade(socket, "403 Forbidden");
    if (this.pending >= MAX_PENDING_SOCKETS) return refuseUpgrade(socket, "503 Service Unavailable");
    sockets[kind].handleUpgrade(request, socket, head, (accepted) => this.accept(accepted, sourceOf(request), kind, request.socket));
  }

  /**
   * A browser may open a socket only from one of this server's own addresses. A request with no
   * origin at all is not one a browser made, and is left to the token to judge.
   */
  private originAllowed(request: IncomingMessage) {
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    if (this.options.allowedOrigins().includes(origin)) return true;
    /**
     * An origin naming the very host the socket was opened on is our own, whatever the host is
     * called: a browser cannot forge the Host header, and Tailscale Serve passes the name and scheme
     * it answered on.
     */
    const host = forwardedHost(request);
    const scheme = forwardedScheme(request);
    return host !== null && origin === `${scheme}://${host}`;
  }

  private accept(socket: WebSocket, source: string, kind: PairedDeviceKind, wire: Session["wire"]) {
    let session: Session | null = null;
    this.pending += 1;
    const named = () => {
      if (this.pending > 0) this.pending -= 1;
      clearTimeout(deadline);
    };
    const deadline = setTimeout(() => { if (!session) hangUp(socket, 4008, "This phone never said who it was."); }, AUTH_DEADLINE_MS);
    deadline.unref?.();
    socket.on("close", () => { if (!session) named(); else clearTimeout(deadline); });
    socket.on("error", () => socket.terminate());
    socket.on("pong", (mark) => {
      if (session?.socket !== socket) return;
      session.lastSeenAt = Date.now();
      session.line?.arrived(Number(String(mark)));
      session.feed?.arrived();
    });
    const hear = (data: WebSocket.RawData): void => {
      const message = readClientMessage(data, kind);
      if (!message && session?.kind === "computer" && this.sessions.get(session.id) === session) {
        const rejected = rejectedComputerRequest(data);
        if (rejected) {
          session.transfers.delete(rejected.requestId);
          return this.emit(session, rejected.kind === "input"
            ? { kind: "result", requestId: rejected.requestId, result: { ok: false, message: REMOTE_UNSUPPORTED, revision: 0 } }
            : { kind: "answer", requestId: rejected.requestId, ok: false, message: REMOTE_UNSUPPORTED });
        }
      }
      /** A phone's request that is not one it may make is answered as refused; hanging up would only have it sent again. */
      if (!message && session?.kind === "phone" && this.sessions.get(session.id) === session) {
        const rejected = rejectedPhoneRequest(data);
        if (rejected?.kind === "command") return this.ack(session, rejected.requestId, { ok: false, message: PHONE_UNREADABLE });
        if (rejected) return this.emit(session, { kind: "answer", requestId: rejected.requestId, ok: false, message: PHONE_UNREADABLE });
      }
      if (!message) return refuse(socket, "unreadable", kind === "computer"
        ? "The remote computer could not read this request. Updating AI Coding Tool on the remote computer may help."
        : "That message could not be read.");
      if (session) {
        /** A session dropped while its socket lingers — revoked, or the bridge turned off — is over. */
        if (this.sessions.get(session.id) !== session) return;
        session.lastSeenAt = Date.now();
        if (message.kind === "part") {
          const whole = this.takePart(session, message);
          return whole === null ? undefined : hear(Buffer.from(whole));
        }
        return session.kind === "computer" ? this.onComputerMessage(session, message as ComputerClientMessage) : this.onSessionMessage(session, message as MobileClientMessage);
      }
      const opened = message.kind === "pair" ? this.onPair(socket, wire, message, source, kind)
        : message.kind === "resume" ? this.onResume(socket, wire, message, kind)
          : null;
      if (!opened) return;
      named();
      session = opened;
      this.options.onChange();
    };
    socket.on("message", hear);
  }

  /** A command that has already run is acknowledged at the first part of it, so a phone that missed that sends no more. */
  private takePart(session: Session, part: MobileUploadMessage): string | null {
    const handled = this.handled.get(session.deviceId);
    const settled = handled?.get(part.id);
    if (settled) this.ack(session, part.id, settled);
    return handled?.has(part.id) ? null : session.upload.add(part);
  }

  /**
   * A phone re-sends a command whose ack it never saw, so a request ID its device has already run is
   * answered from what it decided the first time and never reaches the window twice. The memory is
   * the device's rather than the session's, because a phone that falls past the buffer resumes into
   * a fresh session with the same outbox.
   */
  private onSessionMessage(session: Session, message: MobileClientMessage) {
    if (message.kind === "query") return this.onQuery(session, message);
    /** A phone checking the line after a sleep or a change of network is answered at once. */
    if (message.kind === "ping") return this.emit(session, { kind: "ping", at: Date.now() });
    if (message.kind === "push-token") return this.options.devices.setPush(session.deviceId, message.push);
    if (message.kind === "saved") return session.line?.keep(message.sequence);
    if (message.kind !== "command") return;
    const { requestId } = message;
    const handled = this.handled.get(session.deviceId);
    if (!handled) return;
    const edit = message.command.type === "task.edit-queued";
    /** An edit's outcome outlives this server, since the phone keeps the words until it hears it. */
    const stored = edit && !handled.has(requestId) ? this.options.devices.editOutcome(session.deviceId, requestId) : null;
    if (stored) handled.set(requestId, stored);
    if (handled.has(requestId)) {
      const settled = handled.get(requestId);
      if (settled) this.ack(session, requestId, settled);
      return;
    }
    const inFlight = [...handled.values()].filter((outcome) => outcome === null).length;
    if (inFlight >= MAX_COMMANDS_IN_FLIGHT) {
      return this.ack(session, requestId, { ok: false, message: "This phone has too many commands still waiting on the computer." });
    }
    handled.set(requestId, null);
    this.trim(handled);
    const settle = (outcome: { ok: true } | { ok: false; message: string }) => {
      if (edit) this.options.devices.rememberEdit(session.deviceId, requestId, outcome);
      this.settle(session, requestId, outcome);
    };
    this.options.command(session.id, message.command).then(
      () => settle({ ok: true }),
      (error: unknown) => settle({ ok: false, message: error instanceof Error ? error.message : String(error) }),
    );
  }

  /**
   * A read is answered once and never remembered: asking twice reads twice, which is harmless, and
   * a phone that lost the answer asks again itself. Too many at once are refused rather than queued.
   */
  /**
   * Another computer's inputs run one after another, so a send lands after the recall of what it
   * carries, and are answered once, with the last one's result. A request already run is answered
   * from what it decided, the way a phone's is.
   */
  private onComputerMessage(session: Session, message: ComputerClientMessage) {
    const workspace = this.options.workspace;
    if (!workspace || message.kind === "pair" || message.kind === "resume" || message.kind === "pong") return;
    if (message.kind === "presence") {
      session.present = message.present;
      return;
    }
    const { requestId } = message;
    if (message.kind === "input" && message.inputs.some((input) => !supportsComputerCommand(COMPUTER_CAPABILITIES, input as AppCommand))) {
      session.transfers.delete(requestId);
      return this.emit(session, { kind: "result", requestId, result: { ok: false, message: REMOTE_UNSUPPORTED, revision: 0 } });
    }
    if (message.kind === "query" && !supportsComputerQuery(COMPUTER_CAPABILITIES, message.query)) {
      session.transfers.delete(requestId);
      return this.emit(session, { kind: "answer", requestId, ok: false, message: REMOTE_UNSUPPORTED });
    }
    if (message.kind === "transfer") {
      if (!session.transfers.has(requestId) && session.transfers.size < MAX_COMMANDS_IN_FLIGHT) session.transfers.set(requestId, Date.now() + COMPUTER_TRANSFER_TIMEOUT_MS);
      return;
    }
    const transferring = isComputerTransfer(message);
    if (!transferring) session.transfers.delete(requestId);
    if (transferring && !session.transfers.has(requestId)) session.transfers.set(requestId, Date.now() + COMPUTER_TRANSFER_TIMEOUT_MS);
    const sent = () => { session.transfers.delete(requestId); };
    if (message.kind === "query") {
      if (session.queries >= MAX_QUERIES_IN_FLIGHT) return this.emit(session, { kind: "answer", requestId, ok: false, message: "That computer is asking for too much at once." }, sent);
      session.queries += 1;
      workspace.query(message.query).then(
        (result) => this.emit(this.answering(session), { kind: "answer", requestId, ok: true, result }, sent),
        (error: unknown) => this.emit(this.answering(session), { kind: "answer", requestId, ok: false, message: error instanceof Error ? error.message : String(error) }, sent),
      ).finally(() => { session.queries -= 1; });
      return;
    }
    const handled = this.handled.get(session.deviceId);
    if (!handled) return;
    /** One still running is answered when it settles, on whichever line the computer has by then. */
    if (handled.has(requestId)) {
      const settled = handled.get(requestId);
      if (settled) this.emit(session, { kind: "result", requestId, result: { ...settled, revision: 0 } }, sent);
      return;
    }
    if ([...handled.values()].filter((outcome) => outcome === null).length >= MAX_COMMANDS_IN_FLIGHT) {
      return this.emit(session, { kind: "result", requestId, result: { ok: false, message: "That computer has too much still waiting.", revision: 0 } }, sent);
    }
    handled.set(requestId, null);
    this.trim(handled);
    workspace.input(message.inputs).then(
      (result) => {
        const { revision: _revision, ...outcome } = result;
        if (handled.has(requestId)) handled.set(requestId, outcome);
        const to = this.answering(session);
        to.feed?.flush();
        this.emit(to, { kind: "result", requestId, result }, sent);
      },
      (error: unknown) => {
        const failed = { ok: false as const, message: error instanceof Error ? error.message : String(error) };
        if (handled.has(requestId)) handled.set(requestId, failed);
        this.emit(this.answering(session), { kind: "result", requestId, result: { ...failed, revision: 0 } }, sent);
      },
    );
  }

  /**
   * Where a request's outcome goes: the session that asked while its line is up, else whichever
   * session of the same device has one. A device that lost the line may have come back as a new
   * session, and asks again for what it is still owed; the answer must find it there.
   */
  private answering(session: Session): Session {
    if (session.socket && this.sessions.get(session.id) === session) return session;
    let live: Session | null = null;
    for (const entry of this.sessions.values()) {
      if (entry.deviceId === session.deviceId && entry.socket && (!live || entry.startedAt >= live.startedAt)) live = entry;
    }
    return live ?? session;
  }

  private onQuery(session: Session, message: MobileQueryRequest) {
    const { requestId } = message;
    if (session.queries >= MAX_QUERIES_IN_FLIGHT) {
      return this.emit(session, { kind: "answer", requestId, ok: false, message: "This phone is asking for too much at once." });
    }
    session.queries += 1;
    this.options.query(session.id, message.query).then(
      (result) => this.answer(session, requestId, result),
      (error: unknown) => this.emit(session, { kind: "answer", requestId, ok: false, message: error instanceof Error ? error.message : String(error) }),
    ).finally(() => { session.queries -= 1; });
  }

  /** A large answer goes in parts to a phone that takes them, so its own taps and the open thread are not held up behind it. */
  private answer(session: Session, requestId: string, result: unknown) {
    if (session.line && session.version >= LEAN_PHONE_PROTOCOL_VERSION) {
      const text = stringifyWorkspaceJson(result);
      if (text.length > MOBILE_WHOLE_ANSWER) return session.line.answer(requestId, text);
    }
    this.emit(session, { kind: "answer", requestId, ok: true, result });
  }

  /** Only a settled request may be forgotten: forgetting one in flight would let a resend run it twice. */
  private trim(handled: Map<string, AckOutcome | null>) {
    for (const [requestId, outcome] of handled) {
      if (handled.size <= MAX_HANDLED_REQUESTS) return;
      if (outcome !== null) handled.delete(requestId);
    }
  }

  private settle(session: Session, requestId: string, outcome: AckOutcome) {
    const handled = this.handled.get(session.deviceId);
    if (handled?.has(requestId)) handled.set(requestId, outcome);
    this.ack(this.answering(session), requestId, outcome);
  }

  /** A phone takes an acknowledged command to be on its screen already, so what it changed goes first. */
  private ack(session: Session, requestId: string, outcome: AckOutcome) {
    session.line?.flush();
    this.emit(session, outcome.ok ? { kind: "ack", requestId, ok: true } : { kind: "ack", requestId, ok: false, message: outcome.message });
  }

  private onPair(socket: WebSocket, wire: Session["wire"], request: MobilePairRequest & Greeting, source: string, kind: PairedDeviceKind): Session | null {
    if (!versionAccepted(request, kind, socket)) return null;
    /** A code buys a device, so it is not spent on a socket that has already gone. */
    if (socket.readyState !== socket.OPEN) return null;
    const outcome = this.options.devices.redeem(request.code, request.deviceName, source, Date.now(), kind);
    if (!outcome.ok) {
      refuse(socket, outcome.code, outcome.message);
      return null;
    }
    const session = this.openSession(request, kind, outcome.device.id, outcome.device.name, Date.now());
    this.attach(session, socket, wire, request.version);
    this.emit(session, { kind: "paired", deviceId: outcome.device.id, deviceName: outcome.device.name, token: outcome.token });
    /** A token nobody received is a device that will never connect, so it is taken back. */
    if (socket.readyState !== socket.OPEN) {
      this.forget(session);
      this.options.devices.revoke(outcome.device.id);
      return null;
    }
    this.sendCapabilities(session);
    this.sendName(session);
    void this.sendSnapshot(session);
    return session;
  }

  /**
   * Device tokens are 256 bits, so guessing one is not a threat worth rate-limiting — and counting
   * unknown tokens against the pairing bucket would let any peer that can reach the port lock the
   * real phone out, since a reverse proxy makes every phone the same source address.
   */
  private onResume(socket: WebSocket, wire: Session["wire"], request: MobileResumeRequest & Greeting, kind: PairedDeviceKind): Session | null {
    if (!versionAccepted(request, kind, socket)) return null;
    const now = Date.now();
    const device = this.options.devices.authenticate(request.token);
    /** A token this computer cannot check yet is not a token it refused: the device keeps it and asks again. */
    if (!device && this.options.devices.unreadable) {
      refuse(socket, "internal", "This computer could not read its paired devices. Try again in a moment.");
      return null;
    }
    if (!device || device.kind !== kind) {
      refuse(socket, "unauthorized", kind === "computer" ? "This computer is not paired with the other one." : "This phone is not paired with this computer.");
      return null;
    }
    this.options.devices.markSeen(device.id, now);
    const held = this.resumed(device.id, request);
    if (held) {
      this.attach(held, socket, wire, request.version);
      for (const entry of held.buffer) if (entry.sequence > request.lastSequence) write(socket, entry.text);
      /** A device with nothing to catch up on is still owed a frame, or it waits for the next tick to call itself live. */
      this.emit(held, { kind: "ping", at: now });
      this.sendCapabilities(held);
      this.sendName(held);
      if (held.line) void this.sendSnapshot(held);
      held.feed?.resume();
      return held;
    }
    const session = this.openSession(request, kind, device.id, device.name, now, device.lastSeenAt ?? now);
    this.attach(session, socket, wire, request.version);
    this.sendCapabilities(session);
    this.sendName(session);
    void this.sendSnapshot(session);
    return session;
  }

  /** The session a device comes back to, if it still knows the device's place, with its numbering back at that place. */
  private resumed(deviceId: string, { sessionId, lastSequence }: MobileResumeRequest): Session | null {
    const parted = this.parted.get(deviceId);
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId) ?? (parted?.id === sessionId ? parted : undefined);
    if (session?.deviceId !== deviceId || lastSequence > session.sequence) return null;
    if (!session.line) return replayable(session, lastSequence) ? session : null;
    if (!session.line.resume(lastSequence)) return null;
    session.sequence = lastSequence;
    session.awaitingSnapshot = true;
    if (session === parted) this.parted.delete(deviceId);
    this.sessions.set(session.id, session);
    return session;
  }

  /** Pings what is connected, hangs up on what has gone quiet, and forgets what will not come back. */
  private tick() {
    const now = Date.now();
    let moved = false;
    for (const session of [...this.sessions.values()]) {
      if (session.socket) {
        const read = session.wire?.bytesRead ?? 0;
        if (read !== session.bytesRead) session.lastSeenAt = now;
        session.bytesRead = read;
        for (const [id, deadline] of session.transfers) if (deadline <= now) session.transfers.delete(id);
        if (!session.transfers.size && now - session.lastSeenAt > MOBILE_DEAD_AFTER_MS) {
          session.socket.terminate();
          continue;
        }
        this.emit(session, { kind: "ping", at: now });
        continue;
      }
      if (session.expiresAt !== null && now >= session.expiresAt) {
        this.forget(session);
        if (session.line) this.parted.set(session.deviceId, session);
        moved = true;
      }
    }
    if (moved) this.options.onChange();
  }

  private async serve(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET") return plain(response, 405, "Method not allowed");
    if (url.pathname === SOCKET_PATH) return plain(response, 400, "This address is a WebSocket.");
    /** The instance header tells this process's server from another copy's behind the same name. */
    if (url.pathname === MOBILE_HEALTH_PATH) return plain(response.setHeader(MOBILE_INSTANCE_HEADER, MOBILE_INSTANCE), 200, MOBILE_HEALTH_RESPONSE);
    plain(response, 404, "Not found");
  }
}

/** Whether the buffer still reaches back to what a computer says it saw. */
function replayable(session: Session, lastSequence: number) {
  if (lastSequence === session.sequence) return true;
  const oldest = session.buffer[0];
  return oldest !== undefined && oldest.sequence <= lastSequence + 1;
}

function write(socket: WebSocket | null, text: string, sent?: () => void) {
  if (socket && socket.readyState === socket.OPEN) socket.send(text, sent);
  else sent?.();
}

/**
 * Hangs up, and makes sure the hanging up finishes. A close is a handshake a client is free to
 * ignore, and one that does keeps delivering messages until `ws` gives up on it, so the socket is
 * cut shortly after rather than left to a peer's good manners.
 */
function hangUp(socket: WebSocket | null, code: number, reason: string) {
  if (!socket) return;
  socket.close(code, reason);
  const timer = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
  timer.unref?.();
}

/** A refusal is the last thing a socket hears: it carries no session, so it is numbered zero. */
function refuse(socket: WebSocket, code: MobileErrorCode, message: string) {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ kind: "error", sequence: 0, code, message }));
  hangUp(socket, 4001, code);
}

function refuseUpgrade(socket: Duplex, status: string) {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/** Computers connect best effort across versions; a phone app and this computer must each read the other. */
function versionAccepted(request: MobilePairRequest | MobileResumeRequest, kind: PairedDeviceKind, socket: WebSocket) {
  if (kind === "computer") return true;
  if (request.version < OLDEST_PHONE_PROTOCOL_VERSION) {
    refuse(socket, "version", "This app is out of date for your computer. Update the app to carry on.");
    return false;
  }
  if (MOBILE_PROTOCOL_VERSION < (request.oldestComputer ?? 0)) {
    refuse(socket, "version", "AI Coding Tool on your computer is out of date for this app. Update it on your computer to carry on.");
    return false;
  }
  return true;
}

function plain(response: ServerResponse, status: number, text: string) {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
  response.end(text);
}
