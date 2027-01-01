import { createRemoteWorkspaceReader } from "../../../src/application/remote-workspace.ts";
import { COMPUTER_CAPABILITIES, REMOTE_UNSUPPORTED, type ComputerCapabilities } from "../../../src/contracts/computer-capabilities.ts";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_ENCODED_BYTES, MAX_ATTACHMENTS } from "../../../src/domain/conversation.ts";
import { ATTACHMENT_PART_LENGTH, COMPUTER_PROTOCOL_VERSION, COMPUTER_SEND_TOO_LARGE, type ComputerQuery, type ComputerServerMessage } from "../../../src/contracts/computers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { readFileSync } from "node:fs";
import WebSocket, { WebSocketServer } from "ws";
import type { ThreadNotice } from "../../../src/contracts/ipc.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import { emptyWorkspaceState, type WorkspaceState } from "../../../src/application/workspace-state.ts";
import { parseWorkspaceJson, stringifyWorkspaceJson } from "../../../src/application/workspace-json.ts";
import type { WorkspaceInput } from "../../../src/application/workspace-reducer.ts";
import type { WorkspaceUpdate } from "../../../src/application/workspace-runtime.ts";
import type { ComputerStatus } from "../../../src/domain/computers.ts";
import { MOBILE_PING_INTERVAL_MS } from "../../../src/domain/mobile.ts";
import { MOBILE_PROTOCOL_VERSION } from "../../../src/contracts/mobile.ts";
import { MobileServer, WORKSPACE_SOCKET_PATH } from "../../../src/main/mobile/mobile-server.mts";
import { PairingStore } from "../../../src/main/mobile/pairing.mts";
import { COMPUTER_RESTARTED, createComputerClient, type ComputerClient, type ComputerClientOptions } from "../../../src/main/computers/computer-client.mts";
import { useAttachmentsDirectory } from "../../../src/main/attachment-store.ts";
import { takeAttachmentPart } from "../../../src/main/attachment-uploads.ts";
import { createComputerLinks } from "../../../src/main/computers/computer-links.mts";
import { task } from "../../application/workspace-reducer-fixtures.mts";

async function until<T>(check: () => T | null | false | undefined, message: string): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

/** A host with a workspace of its own, taking computers on the bridge the way the app and aic serve do. */
async function host(t: { onTestFinished(callback: () => void | Promise<void>): void }, options: { gate?: Promise<void>; query?: (query: ComputerQuery) => Promise<unknown> } = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-computers-"));
  const devices = new PairingStore(path.join(folder, "mobile-devices.v1.json"));
  let state: WorkspaceState = { ...emptyWorkspaceState(), threads: [task("first", { title: "First" })] };
  let revision = 0;
  const listeners = new Set<(update: WorkspaceUpdate) => void>();
  const inputs: WorkspaceInput[] = [];
  const server = new MobileServer({
    devices,
    port: 0,
    allowedOrigins: () => [],
    snapshot: async () => { throw new Error("no phones here"); },
    command: async () => {},
    query: async () => null,
    onChange: () => {},
    sessionGraceMs: 60_000,
    workspace: {
      snapshot: () => ({ revision, state }),
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      input: async (batch) => {
        inputs.push(...batch);
        if (batch.some((input) => input.type === "task.rename" && input.title === "slow")) await options.gate;
        if (batch.some((input) => input.type === "task.rename" && input.title === "refuse")) return { ok: false, message: "Refused by the host", revision };
        return { ok: true, revision };
      },
      query: options.query ?? (async (query) => ({ status: "available", patch: `patch for ${query.kind}` })),
    },
  });
  await server.start("127.0.0.1");
  t.onTestFinished(async () => {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  });
  return {
    folder,
    devices,
    inputs,
    server,
    notice: (notice: ThreadNotice) => server.notice(notice, "all"),
    url: `ws://127.0.0.1:${server.port}${WORKSPACE_SOCKET_PATH}`,
    mint: () => devices.mint(Date.now()).code,
    /** Moves the host's state and tells every computer, as the runtime's publisher would. */
    publish: (next: Partial<WorkspaceState>) => {
      state = { ...state, ...next };
      revision += 1;
      const update: WorkspaceUpdate = { revision, patches: Object.entries(next).map(([key, value]) => ({ path: [key], value })) };
      for (const listener of listeners) listener(update);
    },
  };
}

/** A line between a computer and its host that can be cut the way a dropped network cuts it, with neither end told. */
async function cuttable(t: { onTestFinished(callback: () => void | Promise<void>): void }, url: string | (() => string)) {
  const where = () => new URL(typeof url === "string" ? url : url());
  const target = where();
  const open = new Set<net.Socket>();
  const proxy = net.createServer((inbound) => {
    const now = where();
    const outbound = net.connect(Number(now.port), now.hostname);
    open.add(inbound);
    open.add(outbound);
    inbound.pipe(outbound);
    outbound.pipe(inbound);
    const close = () => { inbound.destroy(); outbound.destroy(); open.delete(inbound); open.delete(outbound); };
    for (const end of [inbound, outbound]) { end.on("error", close); end.on("close", close); }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(() => new Promise<void>((resolve) => { for (const socket of open) socket.destroy(); proxy.close(() => resolve()); }));
  const address = proxy.address() as net.AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}${target.pathname}`,
    cut: () => { for (const socket of [...open]) socket.destroy(); },
  };
}

function client(options: Partial<ComputerClientOptions> & Pick<ComputerClientOptions, "url" | "credential">) {
  const statuses: Array<[ComputerStatus, string | null]> = [];
  const states: WorkspaceState[] = [];
  const notices: ThreadNotice[] = [];
  let paired: { deviceId: string; token: string } | null = null;
  const link = createComputerClient({
    host: "other.tail.ts.net",
    deviceName: "This Mac",
    onStatus: (status, error) => statuses.push([status, error]),
    onPaired: (deviceId, _name, token) => { paired = { deviceId, token }; },
    onState: (state) => states.push(state),
    onNotice: (notice) => notices.push(notice),
    ...options,
  });
  return { link, statuses, states, notices, paired: () => paired };
}

test("a computer trades the code for a token, is handed the workspace whole, and drives it in the window's inputs", async (t) => {
  const served = await host(t);
  const mac = client({ url: served.url, credential: { code: served.mint() } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.paired(), "the pairing");
  assert.equal(served.devices.list()[0]?.kind, "computer", "a computer is remembered as one, apart from the phones");
  const first = await until(() => mac.states[0], "the snapshot");
  assert.deepEqual(first.threads.map((thread) => thread.title), ["First"]);
  assert.equal(mac.link.status, "connected");

  served.publish({ threads: [task("first", { title: "Renamed there" })] });
  await until(() => mac.states.at(-1)?.threads[0]?.title === "Renamed there", "the difference landing");

  assert.deepEqual(await mac.link.send([{ type: "task.rename", taskId: "first", title: "Renamed from here" }]), { ok: true, revision: 1 });
  assert.deepEqual(served.inputs, [{ type: "task.rename", taskId: "first", title: "Renamed from here" }]);
  const refused = await mac.link.send([{ type: "task.rename", taskId: "first", title: "refuse" }]);
  assert.equal(refused.ok === false && refused.message, "Refused by the host");
  assert.deepEqual(await mac.link.query({ kind: "branches", workspaceId: "ws" }), { status: "available", patch: "patch for branches" });
  served.notice({ taskId: "first", title: "First", headline: "The run finished." });
  await until(() => mac.notices[0], "the notice crossing");
  assert.deepEqual(mac.notices, [{ taskId: "first", title: "First", headline: "The run finished." }]);

  mac.link.stop();
  await until(() => served.inputs.some((input) => input.type === "view.set-focused"), "the host told nobody is looking once the line dropped");
  assert.deepEqual(served.inputs.at(-1), { type: "view.set-focused", focused: false });
});

test.for([COMPUTER_PROTOCOL_VERSION - 1, COMPUTER_PROTOCOL_VERSION + 1])("a computer on protocol %i pairs, resumes, receives workspace updates, and sends validated commands", async (version, t) => {
  const served = await host(t);
  function connect() {
    const socket = new WebSocket(served.url);
    const messages: ComputerServerMessage[] = [];
    socket.on("message", (data) => messages.push(parseWorkspaceJson(String(data)) as ComputerServerMessage));
    t.onTestFinished(() => socket.close());
    return {
      socket,
      messages,
      waitFor: <K extends ComputerServerMessage["kind"]>(kind: K) =>
        until(() => messages.find((message): message is Extract<ComputerServerMessage, { kind: K }> => message.kind === kind), `the ${kind} message`),
    };
  }
  const first = connect();
  await once(first.socket, "open");
  first.socket.send(JSON.stringify({ kind: "pair", version, code: served.mint(), deviceName: "Another version" }));
  const paired = await first.waitFor("paired");
  const snapshot = await first.waitFor("workspace");
  assert.ok("state" in snapshot.update);
  assert.equal(createRemoteWorkspaceReader()(snapshot.update.state).threads[0]?.title, "First");
  assert.equal(served.devices.list()[0]?.kind, "computer");
  first.socket.close();
  await once(first.socket, "close");

  const resumed = connect();
  await once(resumed.socket, "open");
  resumed.socket.send(JSON.stringify({ kind: "resume", version, token: paired.token, sessionId: snapshot.sessionId, lastSequence: snapshot.sequence }));
  await resumed.waitFor("ping");
  served.publish({ threads: [task("first", { title: "Changed remotely" })] });
  const update = await resumed.waitFor("workspace");
  assert.deepEqual(update.update, { revision: 1, patches: [{ path: ["threads"], value: [task("first", { title: "Changed remotely" })] }] });

  const input = { type: "task.rename", taskId: "first", title: "Changed from another version" };
  resumed.socket.send(JSON.stringify({ kind: "input", requestId: "rename", inputs: [input] }));
  const result = await resumed.waitFor("result");
  assert.equal(result.requestId, "rename");
  assert.deepEqual(result.result, { ok: true, revision: 1 });
  assert.ok(served.inputs.some((received) => received.type === "task.rename" && received.title === input.title));

  resumed.socket.send(JSON.stringify({ kind: "input", requestId: "invalid", inputs: [{ type: "task.rename", taskId: "first", title: 42 }] }));
  const error = await until(() => resumed.messages.find((message) => message.kind === "result" && message.requestId === "invalid"), "a correlated rejection");
  assert.ok(error.kind === "result" && !error.result.ok);
  assert.equal(error.result.message, REMOTE_UNSUPPORTED);
  assert.equal(resumed.socket.readyState, WebSocket.OPEN);
  assert.deepEqual(served.inputs.filter((received) => received.type === "task.rename"), [input]);
});

test("a wrong code and a stale token are refused, and only asked again when told to", async (t) => {
  const served = await host(t);
  served.mint();
  const wrong = client({ url: served.url, credential: { code: "NOTTHECODE" } });
  t.onTestFinished(() => wrong.link.stop());
  await until(() => wrong.statuses.some(([status, error]) => status === "offline" && error?.includes("wrong or has expired")), "the refusal");
  const stale = client({ url: served.url, credential: { token: "not-a-token" } });
  t.onTestFinished(() => stale.link.stop());
  await until(() => stale.statuses.some(([status, error]) => status === "offline" && error?.includes("not paired")), "the stale token turned away");
  assert.equal(stale.statuses.filter(([status]) => status === "connecting").length, 1, "a line the host will not have back is not dialled again soon");
  stale.link.reconnect();
  await until(() => stale.statuses.filter(([status]) => status === "connecting").length === 2, "asking again when told to");
  wrong.link.reconnect();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(wrong.statuses.filter(([status]) => status === "connecting").length, 1, "a spent code is never tried again");
});

test("a line that drops and resumes where nothing changed is live again, keeping the reason it went down", async (t) => {
  const served = await host(t);
  const line = await cuttable(t, served.url);
  const pairing = client({ url: line.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const mac = client({ url: line.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the first connection");
  const snapshots = mac.states.length;
  line.cut();
  await until(() => mac.statuses.some(([status]) => status === "offline"), "noticing the drop");
  await until(() => mac.link.status === "connected", "the resumed line counted as live");
  assert.equal(mac.states.length, snapshots, "a resume with nothing missed sends no state");
  assert.equal((await mac.link.send([{ type: "task.rename", taskId: "first", title: "after the drop" }])).ok, true);
});

test("what is asked of a paired computer shows at once, over whatever else moves there, and goes back if it did not happen", async (t) => {
  let release!: () => void;
  const served = await host(t, { gate: new Promise<void>((resolve) => { release = resolve; }) });
  const mac = client({ url: served.url, credential: { code: served.mint() } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.states[0], "the snapshot");
  const title = () => mac.states.at(-1)?.threads[0]?.title;
  const sent = mac.link.send([{ type: "task.rename", taskId: "first", title: "slow" }]);
  assert.equal(title(), "slow", "shown before the host has heard of it");
  served.publish({ composerFocus: 7 });
  await until(() => mac.states.at(-1)?.composerFocus === 7, "the host moving meanwhile");
  assert.equal(title(), "slow");
  release();
  await sent;
  assert.equal(title(), "First", "the host's own state is what stays");
});

test("a computer is handed the open conversation and what ended while it was away first, and the others after", async (t) => {
  const served = await host(t);
  const pairing = client({ url: served.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const said = (id: string, patch: object = {}) => task(id, { messages: [{ id: `${id}-1`, kind: "user", text: `Asked in ${id}`, at: 1 }], ...patch });
  const threads = [said("first"), said("ended", { runEndedAt: Date.now() + 1_000 }), said("other", { runEndedAt: 1 })];
  served.publish({ threads, currentId: "first" });
  const mac = client({ url: served.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  const first = await until(() => mac.states[0], "the snapshot");
  assert.deepEqual(first.threads.map((thread) => [thread.messages.length, thread.historySummary?.messageCount]), [[1, undefined], [1, undefined], [0, 1]]);
  await until(() => mac.states.at(-1)?.threads.every((thread) => thread.messages.length), "the other conversation");
  assert.deepEqual(mac.states.at(-1)?.threads.map((thread) => thread.historySummary), [undefined, undefined, undefined]);
});

test("a send in flight when the line drops is carried again once it is back, and runs once", async (t) => {
  let release!: () => void;
  const served = await host(t, { gate: new Promise<void>((resolve) => { release = resolve; }) });
  const line = await cuttable(t, served.url);
  const pairing = client({ url: line.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const mac = client({ url: line.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the first connection");
  const sent = mac.link.send([{ type: "task.rename", taskId: "first", title: "slow" }]);
  await until(() => served.inputs.some((input) => input.type === "task.rename"), "the send reaching the host");
  line.cut();
  await until(() => mac.statuses.some(([status]) => status === "offline"), "noticing the drop");
  await until(() => mac.link.status === "connected", "the line back");
  release();
  assert.equal((await sent).ok, true, "the answer finds the line it came back on");
  assert.equal(served.inputs.filter((input) => input.type === "task.rename").length, 1, "the carried request is not run twice");
});

test("a send in flight when the other computer restarts is refused rather than run twice", async (t) => {
  let release!: () => void;
  const served = await host(t, { gate: new Promise<void>((resolve) => { release = resolve; }) });
  const line = await cuttable(t, () => `ws://127.0.0.1:${served.server.port}${WORKSPACE_SOCKET_PATH}`);
  const pairing = client({ url: line.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const mac = client({ url: line.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the first connection");
  const sent = mac.link.send([{ type: "task.rename", taskId: "first", title: "slow" }]);
  await until(() => served.inputs.some((input) => input.type === "task.rename"), "the send reaching the host");
  release();
  line.cut();
  await served.server.stop();
  await served.server.start("127.0.0.1");
  await assert.rejects(sent, (error: Error) => error.message === COMPUTER_RESTARTED);
  assert.equal(served.inputs.filter((input) => input.type === "task.rename").length, 1, "a restarted computer is not handed what it may have run");
  await until(() => mac.link.status === "connected", "the line back");
  assert.equal((await mac.link.send([{ type: "task.rename", taskId: "first", title: "after the restart" }])).ok, true);
});

test("a computer that refused once and then took the line back is dialled again soon after the next drop", async (t) => {
  const served = await host(t);
  const line = await cuttable(t, served.url);
  const pairing = client({ url: line.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const real = served.devices.authenticate.bind(served.devices);
  let refuse = true;
  served.devices.authenticate = (given: string, at?: number) => refuse ? null : real(given, at);
  const mac = client({ url: line.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.statuses.some(([status, error]) => status === "offline" && error?.includes("not paired")), "the refusal");
  refuse = false;
  mac.link.reconnect();
  await until(() => mac.link.status === "connected", "taken back");
  const dials = mac.statuses.filter(([status]) => status === "connecting").length;
  line.cut();
  await until(() => mac.statuses.filter(([status]) => status === "connecting").length > dials, "dialled again on the usual pause, not the refusal's");
});

test("a host that cannot read its paired devices says so, and is not taken to have unpaired anyone", async (t) => {
  const served = await host(t);
  const pairing = client({ url: served.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  served.devices.authenticate = () => null;
  Object.defineProperty(served.devices, "unreadable", { get: () => true });
  const mac = client({ url: served.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.statuses.some(([, error]) => error?.includes("could not read its paired devices")), "the reason");
  await until(() => mac.statuses.filter(([status]) => status === "connecting").length >= 2, "dialled again on the usual pause");
  assert.equal(mac.statuses.some(([, error]) => error?.includes("not paired")), false);
});

test("a computer long unreachable is found again under the name Tailscale now gives it", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-links-"));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "computers.v1.json");
  await writeFile(file, JSON.stringify({ version: 1, computers: [{ id: "box", name: "linux-box", host: "linux-box.tail.ts.net", token: "token", pairedAt: 1 }] }));
  const dialled: string[] = [];
  const statuses: Array<(status: ComputerStatus) => void> = [];
  let peers = [{ id: "node-1", host: "linux-box.tail.ts.net", name: "linux-box", os: "linux", online: true }];
  const links = createComputerLinks({
    file,
    deviceName: "This Mac",
    onChanged: () => {},
    onState: () => {},
    onNotice: () => {},
    peers: async () => peers,
    connect: (options) => {
      dialled.push(options.host);
      statuses.push((status) => options.onStatus(status, null));
      return { status: "connecting", state: null, send: async () => ({ ok: true }), query: async () => null, reconnect: () => {}, stop: () => {} } as unknown as ComputerClient;
    },
  });
  t.onTestFinished(() => links.stop());
  links.start();
  statuses[0]!("connected");
  await until(() => (JSON.parse(readFileSync(file, "utf8")) as { computers: Array<{ node?: string }> }).computers[0]?.node === "node-1", "the node learned on connecting");
  statuses[0]!("offline");
  peers = [{ id: "node-1", host: "linux-box-1.tail.ts.net", name: "linux-box", os: "linux", online: true }];
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
  t.onTestFinished(() => { vi.useRealTimers(); });
  links.reconnect();
  await until(() => dialled.length === 2, "dialling the new name");
  assert.deepEqual(dialled, ["linux-box.tail.ts.net", "linux-box-1.tail.ts.net"]);
  assert.equal(links.links()[0]?.host, "linux-box-1.tail.ts.net");
});

test("the links keep the token on disk with the computer's name, and a forgotten computer is cut off", async (t) => {
  const served = await host(t);
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-links-"));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const changes: string[][] = [];
  const states = new Map<string, WorkspaceState>();
  const links = createComputerLinks({
    file: path.join(folder, "computers.v1.json"),
    deviceName: "This Mac",
    onChanged: (held) => changes.push(held.map((link) => `${link.name}:${link.status}`)),
    onState: (id, state) => states.set(id, state),
    onNotice: () => {},
    connect: (options) => createComputerClient({ ...options, url: served.url }),
  });
  t.onTestFinished(() => links.stop());
  links.start();
  assert.deepEqual(changes, [[]]);
  await links.pair("other.tail.ts.net", "linux-box", served.mint());
  await until(() => changes.at(-1)?.some((entry) => entry === "linux-box:connected"), "the paired computer coming online");
  const id = links.links()[0]!.id;
  await until(() => states.get(id), "the paired computer's state arriving");
  const stored = JSON.parse(await readFile(path.join(folder, "computers.v1.json"), "utf8")) as { computers: Array<{ name: string; host: string; token: string }> };
  assert.equal(stored.computers[0]?.name, "linux-box");
  assert.equal(stored.computers[0]?.host, "other.tail.ts.net");
  assert.ok(stored.computers[0]?.token);
  await assert.rejects(links.pair("other.tail.ts.net", "linux-box", "AGAIN"), /already paired/);

  await links.forget(id);
  assert.deepEqual(links.links(), []);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "computers.v1.json"), "utf8")).computers, []);
  await assert.rejects(links.send(id, [{ type: "task.new" }]), /no longer paired/);
});


test("a notice counts as seen only while the user is at a computer whose line is answering", async (t) => {
  const served = await host(t);
  const line = await cuttable(t, served.url);
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-links-"));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const links = createComputerLinks({
    file: path.join(folder, "computers.v1.json"),
    deviceName: "This Mac",
    onChanged: () => {},
    onState: () => {},
    onNotice: () => {},
    connect: (options) => createComputerClient({ ...options, url: line.url }),
  });
  t.onTestFinished(() => links.stop());
  const seen = () => served.server.notice({ taskId: "first", title: "First", headline: "The run finished." }, "attended");
  const connected = () => links.links()[0]?.status === "connected";
  links.start();
  await links.pair("other.tail.ts.net", "linux-box", served.mint());
  await until(connected, "the line");
  assert.equal(seen(), false, "a computer that has said nothing has nobody at it");
  links.setPresent(true);
  await until(seen, "the user being there");
  links.setPresent(false);
  await until(() => !seen(), "the user stepping away");

  links.setPresent(true);
  await until(seen, "the user coming back");
  line.cut();
  await until(() => !seen(), "nobody to see it on a dropped line");
  await until(seen, "the line back, saying again that the user is there");
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MOBILE_PING_INTERVAL_MS + 10_000 });
  t.onTestFinished(() => { vi.useRealTimers(); });
  assert.equal(seen(), false, "a computer that missed a ping may be asleep");
});


test("a computer with no desktop hands each notice to one place: the computer the user is at, else their phone, else every computer", async (t) => {
  const bridge = await import("../../../src/main/mobile/mobile-host.mts");
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-notices-"));
  const pushed = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 200 }));
  const missing = { status: "missing" as const, magicDnsName: null, certs: false, serving: false, error: null };
  await bridge.startMobileHost({
    userData: folder,
    port: 0,
    tailscale: { read: async () => missing, start: async () => ({ ok: true }), stop: async () => ({ ok: true }) },
    send: () => true,
    onState: () => {},
    workspace: { snapshot: () => ({ revision: 0, state: emptyWorkspaceState() }), subscribe: () => () => {}, input: async () => ({ ok: true, revision: 0 }), query: async () => ({ status: "available", patch: "" }) },
  });
  t.onTestFinished(async () => { pushed.mockRestore(); await bridge.stopMobileHost(); await rm(folder, { recursive: true, force: true }); });
  const { port } = await bridge.setMobileEnabled(true);
  const code = async () => (await bridge.createMobilePairingCode()).code;
  const at = { desk: true, laptop: false };
  const join = async (name: keyof typeof at) => {
    const joined = client({ url: `ws://127.0.0.1:${port}${WORKSPACE_SOCKET_PATH}`, deviceName: name, credential: { code: await code() }, present: () => at[name] });
    t.onTestFinished(() => joined.link.stop());
    await until(() => joined.states.length, `${name} on the line`);
    return joined;
  };
  const desk = await join("desk");
  const laptop = await join("laptop");
  const reached = async (taskId: string, places: number) => {
    const got = () => [desk.notices, laptop.notices].map((notices) => notices.filter((notice) => notice.taskId === taskId).length);
    const before = pushed.mock.calls.length;
    bridge.noticeElsewhere({ taskId, title: "First", headline: "The run finished." });
    await until(() => got()[0]! + got()[1]! + pushed.mock.calls.length - before >= places, taskId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { desk: got()[0], laptop: got()[1], phone: pushed.mock.calls.length - before };
  };
  await until(() => bridge.mobileState().sessions.length === 2, "both computers");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await reached("at the desk", 1), { desk: 1, laptop: 0, phone: 0 });

  at.desk = false;
  desk.link.tellPresence();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await reached("nobody there, no phone", 2), { desk: 1, laptop: 1, phone: 0 });

  const phone = new WebSocket(`ws://127.0.0.1:${port}/m/socket`);
  t.onTestFinished(() => phone.close());
  await once(phone, "open");
  const paired = once(phone, "message");
  phone.send(JSON.stringify({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: await code(), deviceName: "iPhone" }));
  await paired;
  phone.send(JSON.stringify({ kind: "push-token", push: { token: "ab".repeat(32), environment: "production" } }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await reached("nobody there, a phone", 1), { desk: 0, laptop: 0, phone: 1 });
});

test("a strip larger than the old socket cap crosses intact, and oversize images leave the link usable", async (t) => {
  const served = await host(t);
  const mac = client({ url: served.url, credential: { code: served.mint() } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the connection");
  const attachments = Array.from({ length: MAX_ATTACHMENTS }, (_, id) => ({ id: String(id), source: `data:image/png;base64,${"A".repeat(512 * 1024)}`, annotations: [] }));
  assert.equal((await mac.link.send([{ type: "attachments.send", attachments }])).ok, true);
  assert.deepEqual(served.inputs, [{ type: "attachments.send", attachments }]);
  await assert.rejects(mac.link.send([{ type: "attachments.send", attachments: [{ id: "oversize", source: `data:image/png;base64,${"A".repeat(MAX_ATTACHMENT_ENCODED_BYTES + 1)}`, annotations: [] }] }]), { message: COMPUTER_SEND_TOO_LARGE });
  assert.equal(served.inputs.length, 1, "the oversized payload never reaches the socket");
  assert.equal(mac.link.status, "connected");
  assert.equal((await mac.link.send([{ type: "task.send", text: "still connected" }])).ok, true);
  assert.deepEqual(await mac.link.query({ kind: "attachment", name: "shot.png" }), { status: "available", patch: "patch for attachment" });
});


test("images sent ahead cross once through a dropped line, their message only names them, and they are shown here without being read back", async (t) => {
  const asked: ComputerQuery[] = [];
  let line: Awaited<ReturnType<typeof cuttable>>;
  const served = await host(t, { query: async (query) => {
    asked.push(query);
    if (asked.length === 4) line.cut();
    return query.kind === "attachment-part" ? takeAttachmentPart(query) : null;
  } });
  useAttachmentsDirectory(served.folder);
  line = await cuttable(t, served.url);
  const pairing = client({ url: line.url, credential: { code: served.mint() } });
  const { token } = await until(() => pairing.paired(), "the pairing");
  pairing.link.stop();
  const mac = client({ url: line.url, credential: { token } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the first connection");

  const bytes = (fill: number) => Buffer.alloc(300_000, fill).toString("base64");
  const ahead = { id: "ahead", source: `data:image/png;base64,${bytes(1)}`, annotations: [] };
  const marked = { id: "marked", source: `data:image/png;base64,${bytes(2)}`, annotations: [{ kind: "box" as const, x: 0, y: 0, width: 1, height: 1, text: "here" }] };
  await mac.link.send([{ type: "attachments.prepare", attachments: [ahead] }]);
  const sent = mac.link.send([{ type: "attachments.send", attachments: [ahead, marked] }]);
  const moved = mac.link.send([{ type: "task.select", taskId: "first" }]);
  assert.equal((await sent).ok, true);
  await moved;
  assert.ok(mac.statuses.some(([status]) => status === "offline"), "the line dropped on the way");
  const asks = served.inputs.filter((input) => input.type !== "view.set-focused");
  assert.deepEqual(asks.map((input) => input.type), ["attachments.send", "task.select"], "a new thread's send goes before what would move that computer off its draft");
  assert.deepEqual(asks[0]?.type === "attachments.send" && asks[0].attachments, [
    { ...ahead, source: "", path: path.join(served.folder, "attachments", "ahead.png") },
    { ...marked, source: "", path: path.join(served.folder, "attachments", "marked.png") },
  ]);
  assert.equal(await readFile(path.join(served.folder, "attachments", "ahead.png"), "base64"), bytes(1));
  assert.equal(await readFile(path.join(served.folder, "attachments", "marked.png"), "base64"), bytes(2));
  assert.equal(await mac.link.query({ kind: "attachment", name: "ahead.png" }), bytes(1));
  assert.ok(asked.every((query) => query.kind === "attachment-part"), "nothing sent from here is read back");
});

test("an image's parts may arrive in any order and twice, and never write over one already kept", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-parts-"));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  useAttachmentsDirectory(folder);
  const data = Buffer.alloc(40_000, 3).toString("base64");
  const part = (at: number) => ({ name: "parts.png", size: data.length, at, data: data.slice(at, at + ATTACHMENT_PART_LENGTH) });
  assert.equal(await takeAttachmentPart(part(ATTACHMENT_PART_LENGTH)), null);
  assert.equal(await takeAttachmentPart(part(ATTACHMENT_PART_LENGTH)), null);
  const file = await takeAttachmentPart(part(0));
  assert.ok(file);
  assert.equal(await readFile(file, "base64"), data);
  assert.equal(await takeAttachmentPart(part(0)), file, "a part carried again after the last is answered the same");
  await writeFile(path.join(folder, "attachments", "kept.png"), "kept");
  await takeAttachmentPart({ name: "kept.png", size: 4, at: 0, data: "AQID" });
  assert.equal(await readFile(path.join(folder, "attachments", "kept.png"), "utf8"), "kept");
});

test("a full strip of images just under the decoded byte limit crosses intact", async (t) => {
  const served = await host(t);
  const mac = client({ url: served.url, credential: { code: served.mint() } });
  t.onTestFinished(() => mac.link.stop());
  await until(() => mac.link.status === "connected", "the connection");
  const data = Buffer.alloc(MAX_ATTACHMENT_BYTES - 1, 7).toString("base64");
  const attachments = Array.from({ length: MAX_ATTACHMENTS }, (_, id) => ({ id: String(id), source: `data:image/png;base64,${data}`, annotations: [] }));
  assert.equal((await mac.link.send([{ type: "attachments.send", attachments }])).ok, true);
  const sent = served.inputs[0];
  assert.ok(sent?.type === "attachments.send");
  assert.equal(sent.attachments.length, MAX_ATTACHMENTS);
  for (const image of sent.attachments) assert.equal(image.source, attachments[0]!.source);
  assert.equal(mac.link.status, "connected");
}, 30_000);


test("capabilities arrive on pairing and every resume; unfamiliar actions and fields get correlated refusals", async (t) => {
  const served = await host(t);
  const socket = new WebSocket(served.url);
  const messages: ComputerServerMessage[] = [];
  socket.on("message", (data) => messages.push(parseWorkspaceJson(String(data)) as ComputerServerMessage));
  t.onTestFinished(() => socket.close());
  await once(socket, "open");
  socket.send(JSON.stringify({ kind: "pair", version: 999, code: served.mint(), deviceName: "Future client" }));
  await until(() => messages.some((message) => message.kind === "workspace"), "the snapshot");
  assert.deepEqual(messages.find((message) => message.kind === "capabilities")?.capabilities, COMPUTER_CAPABILITIES);
  for (const [requestId, payload] of [
    ["unknown", { kind: "input", inputs: [{ type: "future.command" }] }],
    ["field", { kind: "input", inputs: [{ type: "task.rename", taskId: "first", title: "ignored", future: true }] }],
    ["event", { kind: "input", inputs: [{ type: "action.failed", message: "injected" }] }],
    ["query", { kind: "query", query: { kind: "future-query" } }],
    ["query-field", { kind: "query", query: { kind: "branches", workspaceId: "ws", future: true } }],
  ] as const) {
    socket.send(JSON.stringify({ ...payload, requestId }));
    const answer = await until(() => messages.find((message) => "requestId" in message && message.requestId === requestId), "the rejected request");
    assert.ok(answer.kind === "result" ? !answer.result.ok : answer.kind === "answer" && !answer.ok);
  }
  assert.equal(served.inputs.length, 0);
  socket.send(JSON.stringify({ kind: "input", requestId: "works", inputs: [{ type: "task.rename", taskId: "first", title: "still connected" }] }));
  await until(() => served.inputs.length === 1, "a supported command following the refusals");

  const paired = messages.find((message) => message.kind === "paired")!;
  const snapshot = messages.find((message) => message.kind === "workspace")!;
  socket.close();
  await once(socket, "close");
  const resumed = new WebSocket(served.url);
  const updates: ComputerServerMessage[] = [];
  resumed.on("message", (data) => updates.push(parseWorkspaceJson(String(data)) as ComputerServerMessage));
  t.onTestFinished(() => resumed.close());
  await once(resumed, "open");
  resumed.send(JSON.stringify({ kind: "resume", version: 999, token: paired.token, sessionId: snapshot.sessionId, lastSequence: snapshot.sequence }));
  await until(() => updates.some((message) => message.kind === "ping"), "the resume");
  await until(() => updates.some((message) => message.kind === "capabilities"), "refreshed capabilities");
});


test.for([false, true])("a client reads old state and uses advertised support when present (%s)", async (advertise, t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let peer: WebSocket | undefined;
  const received: string[] = [];
  const told: number[] = [];
  const limited = COMPUTER_CAPABILITIES.filter((name) => name !== "presence" && name !== "prompt-focus" && !name.startsWith("command:task.snooze") && !name.startsWith("query:directories"));
  let sequence = 0;
  let generation = 0;
  const send = (message: object) => peer!.send(stringifyWorkspaceJson({ ...message, sequence: ++sequence }));
  server.on("connection", (socket) => {
    peer = socket;
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.kind === "pair" || message.kind === "resume") {
        generation++;
        if (advertise) send({ kind: "capabilities", capabilities: generation === 1 ? [...limited, "future:capability"] : COMPUTER_CAPABILITIES });
        send({ kind: "workspace", sessionId: "session", update: { revision: generation, state: { threads: [task("old")], currentId: "old", projects: [] } } });
      } else if (message.kind === "presence") {
        told.push(generation);
      } else if (message.kind === "input") {
        received.push(message.inputs[0].type);
        send({ kind: "result", requestId: message.requestId, result: { ok: true, revision: generation } });
      }
    });
  });
  const capabilities: ComputerCapabilities[] = [];
  const mac = client({ url: `ws://127.0.0.1:${address.port}`, credential: { token: "legacy" }, present: () => true, onCapabilities: (value) => capabilities.push(value) });
  t.onTestFinished(async () => {
    mac.link.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const first = await until(() => mac.states[0], "the older snapshot");
  assert.deepEqual(first.sideChats, []);
  const snooze = { type: "task.snooze", taskId: "old", hours: 1 } as const;
  if (advertise) {
    await assert.rejects(mac.link.send([snooze]), /unavailable/);
    await assert.rejects(mac.link.query({ kind: "directories", prefix: "/" }), /unavailable/);
    assert.deepEqual(received, []);
  } else {
    await mac.link.send([snooze]);
    assert.deepEqual(received, ["task.snooze"]);
  }
  await mac.link.send([{ type: "task.rename", taskId: "old", title: "works" }]);
  assert.ok(mac.states.every((state) => state.threads[0]?.title !== "works"), "a host that may land clicks out of order is waited for");
  send({ kind: "workspace", update: { revision: 2, patches: [{ path: ["sideChats"], value: [] }, { path: ["composerFocus"], value: 3 }] } });
  await until(() => mac.states.at(-1)?.composerFocus === 3, "patching the original replica");
  peer!.terminate();
  await until(() => generation === 2 && mac.states.length >= 3, "reconnecting");
  await mac.link.send([snooze]);
  if (advertise) assert.deepEqual(capabilities.at(-1), COMPUTER_CAPABILITIES);
  assert.deepEqual(told, advertise ? [2] : [], "a host that would hang up on word of the user is not sent it");
});
