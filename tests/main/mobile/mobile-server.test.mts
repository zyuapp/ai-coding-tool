import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import WebSocket from "ws";
import { MobileServer } from "../../../src/main/mobile/mobile-server.mts";
import { MOBILE_VOCABULARY } from "../../../src/application/mobile-projection.ts";
import { PairingStore } from "../../../src/main/mobile/pairing.mts";
import { MobileRelay } from "../../../src/main/mobile/session-host.mts";
import { MAX_PENDING_SOCKETS } from "../../../src/domain/mobile.ts";
import { MOBILE_PROTOCOL_VERSION, OLDEST_PHONE_PROTOCOL_VERSION, type MobileClientMessage, type MobileCommand, type MobileQuery, type MobileRequest, type MobileServerMessage, type MobileView } from "../../../src/contracts/mobile.ts";

function view(title: string): MobileView {
  return { groups: [{ projectId: null, name: title, threads: [] }], activity: { priority: [], running: [], threads: [], snoozed: [] }, theme: { dark: "aicodingtool-dark", light: "aicodingtool-light", mode: "dark" }, engines: {}, upkeep: [], dictation: false, usage: { engines: [], composer: null }, thread: null, draft: null, error: null };
}

async function until<T>(check: () => T | null | false | undefined, message: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function harness(t: { onTestFinished(callback: () => void | Promise<void>): void }) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "aicodingtool-mobile-"));
  const devices = new PairingStore(path.join(folder, "mobile-devices.v1.json"));
  const commands: MobileCommand[] = [];
  const queries: MobileQuery[] = [];
  let refuseQuery: string | null = null;
  let answer: unknown = { status: "available", patch: "" };
  let snapshot = view("first");
  let refuseSnapshot: string | null = null;
  let held: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const server = new MobileServer({
    devices,
    port: 0,
    allowedOrigins: () => [`http://127.0.0.1:${server.port}`],
    snapshot: async () => {
      if (refuseSnapshot) throw new Error(refuseSnapshot);
      if (held) await held;
      return snapshot;
    },
    command: async (_sessionId, command) => { commands.push(command); },
    query: async (_sessionId, query) => {
      if (refuseQuery) throw new Error(refuseQuery);
      queries.push(query);
      return answer;
    },
    onChange: () => { changes += 1; },
    sessionGraceMs: 0,
  });
  let changes = 0;
  await server.start("127.0.0.1");
  t.onTestFinished(async () => {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  });
  return {
    server,
    devices,
    commands,
    origin: `http://127.0.0.1:${server.port}`,
    socketUrl: `ws://127.0.0.1:${server.port}/m/socket`,
    changed: () => changes,
    setSnapshot: (next: MobileView) => { snapshot = next; },
    refuse: (message: string | null) => { refuseSnapshot = message; },
    queries,
    refuseQuery: (message: string | null) => { refuseQuery = message; },
    answerQuery: (next: unknown) => { answer = next; },
    /** Makes the next snapshot wait, so a test can publish into the gap before it lands. */
    hold: () => {
      held = new Promise<void>((resolve) => { release = resolve; });
      return () => { held = null; release?.(); };
    },
  };
}

/** A socket with everything it has been told, so a test waits for a message rather than a moment. */
function phone(url: string, options?: WebSocket.ClientOptions) {
  const socket = new WebSocket(url, options);
  const messages: MobileServerMessage[] = [];
  const closes: number[] = [];
  socket.on("message", (data) => messages.push(JSON.parse(String(data)) as MobileServerMessage));
  socket.on("close", (code) => closes.push(code));
  socket.on("error", () => undefined);
  const send = (message: MobileClientMessage) => socket.send(JSON.stringify(message));
  return {
    socket,
    messages,
    closes,
    send,
    opened: () => new Promise<void>((resolve, reject) => {
      socket.on("open", () => resolve());
      socket.on("error", reject);
    }),
    waitFor: <K extends MobileServerMessage["kind"]>(kind: K) =>
      until(() => messages.find((message): message is Extract<MobileServerMessage, { kind: K }> => message.kind === kind), `no ${kind} message arrived`),
  };
}

test("the server answers its health check and nothing else over plain HTTP", async (t) => {
  const { origin } = await harness(t);
  assert.equal(await (await fetch(`${origin}/m/health`)).text(), "aicodingtool-mobile-v1");
  for (const target of ["/", "/m", "/m/", "/m/index.html", "/m/../../package.json"]) {
    assert.equal((await fetch(`${origin}${target}`, { redirect: "manual" })).status, 404, target);
  }
  assert.equal((await fetch(`${origin}/m/`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${origin}/m/socket`)).status, 400, "the socket address is only an upgrade");
});

test("a snapshot names this build's engines, modes, models and efforts for a phone app built apart from it", async (t) => {
  const { devices, socketUrl } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();

  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const opening = await client.waitFor("snapshot");
  assert.deepEqual(opening.vocabulary, MOBILE_VOCABULARY);
  const claude = MOBILE_VOCABULARY.engines.find((engine) => engine.id === "claude");
  assert.equal(claude?.label, "Claude");
  assert.ok(claude?.models.some((model) => model.id === "opus" && model.efforts.includes("high")));
  assert.deepEqual(claude?.policies.map((policy) => policy.id), ["autonomous", "bypass", "allow-edits", "confirm"]);
  assert.equal(MOBILE_VOCABULARY.efforts.find((effort) => effort.id === "ultra")?.delegates, true);
});

test("a snapshot says the computer takes a push token, and a phone's token is kept on its pairing", async (t) => {
  const { devices, socketUrl } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();

  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  assert.equal((await client.waitFor("snapshot")).push, true);
  const push = { token: "cd".repeat(32), environment: "production" as const };
  client.send({ kind: "push-token", push });
  await until(() => devices.pushTargets()[0], "the token was never kept");
  assert.deepEqual(devices.pushTargets()[0]?.push, push);
  assert.deepEqual(client.closes, []);
});

test("a phone trades its code for a token and is handed the view", async (t) => {
  const { devices, socketUrl, server, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();

  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await client.waitFor("paired");
  assert.equal(paired.sequence, 1);
  assert.match(paired.token, /^[0-9a-f]{64}$/);
  assert.equal(devices.authenticate(paired.token)?.id, paired.deviceId);

  const snapshot = await client.waitFor("snapshot");
  assert.equal(snapshot.sequence, 2);
  assert.deepEqual(snapshot.view, view("first"));
  assert.deepEqual(server.sessionViews().map((session) => [session.deviceName, session.connection]), [["iPhone", "live"]]);

  const command: MobileCommand = { type: "task.select", taskId: "task-1" };
  client.send({ kind: "command", requestId: "request-1", command });
  const ack = await client.waitFor("ack");
  assert.equal(ack.ok, true);
  assert.deepEqual(commands, [command]);

  client.send({ kind: "command", requestId: "request-2", command: { type: "task.select", taskId: "" } as MobileCommand });
  const refused = await until(() => client.messages.find((message) => message.kind === "ack" && message.requestId === "request-2"), "a refusal for the command the guard turned away");
  assert.equal(refused.kind === "ack" && refused.ok, false, "a command that fails the guard is refused rather than hung up on, so the phone stops sending it");
  assert.deepEqual(commands, [command], "and it never reaches the window");
  assert.equal(client.socket.readyState, WebSocket.OPEN);
});

test("a phone that drops resumes where it was, and falls back to a snapshot when it cannot", async (t) => {
  const { devices, socketUrl, server, setSnapshot } = await harness(t);
  const code = devices.mint(Date.now());
  const first = phone(socketUrl);
  await first.opened();
  first.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await first.waitFor("paired");
  const opening = await first.waitFor("snapshot");
  const sessionId = opening.sessionId;

  first.socket.close();
  await until(() => server.sessionViews()[0]?.connection === "offline", "the session never went offline");
  for (const title of ["on the way", "while away"]) {
    setSnapshot(view(title));
    server.publish(() => view(title), sessionId);
  }

  const back = phone(socketUrl);
  t.onTestFinished(() => back.socket.close());
  await back.opened();
  back.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, sessionId, lastSequence: opening.sequence });
  const missed = await back.waitFor("patch");
  assert.equal(missed.sequence, opening.sequence + 2, "the numbering goes on from what the phone saw, after the frame that says the line is up");
  assert.deepEqual(missed.patch, { list: { rows: [], groups: [{ projectId: null, name: "while away", threads: [] }], priority: [], running: [], threads: [], snoozed: [] } });
  assert.equal(back.messages.some((message) => message.kind === "snapshot"), false, "a resume that worked costs no snapshot");
  assert.equal(server.sessionViews().length, 1, "the session was picked up rather than replaced");

  back.socket.close();
  await until(() => server.sessionViews()[0]?.connection === "offline", "the session never went offline");
  setSnapshot(view("second"));
  const behind = phone(socketUrl);
  t.onTestFinished(() => behind.socket.close());
  await behind.opened();
  behind.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, sessionId, lastSequence: 1 });
  const snapshot = await behind.waitFor("snapshot");
  assert.deepEqual(snapshot.view, view("second"), "a phone whose place is not known is handed the view the window has now");
  assert.notEqual(snapshot.sessionId, sessionId, "a phone whose place is not known is given a session of its own");
});

test("a socket is refused without a token this Mac knows, and without an origin it served", async (t) => {
  const { socketUrl, origin, server, devices } = await harness(t);

  const stranger = phone(socketUrl);
  await stranger.opened();
  stranger.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: "0".repeat(64), lastSequence: 0 });
  const refused = await stranger.waitFor("error");
  assert.equal(refused.code, "unauthorized");
  await until(() => stranger.closes.length > 0, "the refused socket stayed open");
  assert.equal(server.sessionViews().length, 0);

  const outdated = phone(socketUrl);
  t.onTestFinished(() => outdated.socket.close());
  await outdated.opened();
  outdated.send({ kind: "pair", version: OLDEST_PHONE_PROTOCOL_VERSION - 1, code: devices.mint(Date.now()).code, deviceName: "iPhone" });
  const tooOld = await outdated.waitFor("error");
  assert.equal(tooOld.code, "version");
  assert.match(tooOld.message, /Update the app/);

  const ahead = phone(socketUrl);
  t.onTestFinished(() => ahead.socket.close());
  await ahead.opened();
  ahead.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION + 2, oldestComputer: MOBILE_PROTOCOL_VERSION + 1, code: devices.mint(Date.now()).code, deviceName: "iPhone" });
  const tooNew = await ahead.waitFor("error");
  assert.equal(tooNew.code, "version");
  assert.match(tooNew.message, /Update it on your computer/);

  const newer = phone(socketUrl);
  t.onTestFinished(() => newer.socket.close());
  await newer.opened();
  newer.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION + 1, oldestComputer: MOBILE_PROTOCOL_VERSION, code: devices.mint(Date.now()).code, deviceName: "iPhone" });
  await newer.waitFor("paired");

  const allowed = phone(socketUrl, { origin });
  t.onTestFinished(() => allowed.socket.close());
  await allowed.opened();

  const foreign = phone(socketUrl, { origin: "https://evil.example" });
  await assert.rejects(foreign.opened(), /403/);
});

test("a command re-sent after a lost ack is answered, not run again", async (t) => {
  const { devices, socketUrl, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  await client.waitFor("snapshot");

  const command: MobileCommand = { type: "task.send", taskId: "task-1", text: "ship it" };
  client.send({ kind: "command", requestId: "request-1", command });
  const first = await client.waitFor("ack");
  assert.equal(first.ok, true);

  client.send({ kind: "command", requestId: "request-1", command });
  await until(() => client.messages.filter((message) => message.kind === "ack").length === 2, "the resend went unanswered");
  assert.deepEqual(commands, [command], "the window was asked once");
});

test("an edit's outcome outlives the server, so an edit re-sent after a restart is answered, not run again", async (t) => {
  const { server, devices, socketUrl, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await client.waitFor("paired");
  await client.waitFor("snapshot");
  const edit: MobileCommand = { type: "task.edit-queued", taskId: "task-1", messageId: "q1" };
  client.send({ kind: "command", requestId: "edit-1", command: edit });
  await client.waitFor("ack");
  client.socket.close();

  await server.stop();
  await server.start("127.0.0.1");
  const again = phone(`ws://127.0.0.1:${server.port}/m/socket`, { origin: `http://127.0.0.1:${server.port}` });
  t.onTestFinished(() => again.socket.close());
  await again.opened();
  again.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, lastSequence: 0 });
  await again.waitFor("snapshot");
  again.send({ kind: "command", requestId: "edit-1", command: edit });
  assert.equal((await again.waitFor("ack")).ok, true);
  assert.deepEqual(commands, [edit], "the window was asked once");
});

test("a phone whose pairing is revoked loses the session with it", async (t) => {
  const { devices, socketUrl, server } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await client.waitFor("paired");
  await client.waitFor("snapshot");

  devices.revoke(paired.deviceId);
  server.dropDevice(paired.deviceId);
  await until(() => client.closes.length > 0, "the revoked phone was left connected");
  assert.equal(server.sessionViews().length, 0);
});

test("a view the window will not give up is reported rather than dropped", async (t) => {
  const { devices, socketUrl, refuse, server } = await harness(t);
  refuse("The AI Coding Tool window is not open.");
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();

  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const failed = await client.waitFor("error");
  assert.equal(failed.code, "internal");
  assert.match(failed.message, /window is not open/);
  /** A session that never got its view is not kept: the phone is hung up on and dials into a fresh one. */
  await until(() => client.closes.length > 0, "the phone was left on a session with no view");
  assert.equal(server.sessionViews().length, 0);
});

test("a command whose acknowledgement was lost before the session expired is still only run once", async (t) => {
  const { devices, socketUrl, server, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const first = phone(socketUrl);
  await first.opened();
  first.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await first.waitFor("paired");
  const opening = await first.waitFor("snapshot");
  const command: MobileCommand = { type: "task.send", taskId: "task-1", text: "ship it" };
  first.send({ kind: "command", requestId: "request-1", command });
  await first.waitFor("ack");

  first.socket.close();
  await until(() => server.sessionViews()[0]?.connection === "offline", "the session never went offline");
  (server as unknown as { tick(): void }).tick();
  assert.equal(server.sessionViews().length, 0, "the session outlived its grace");

  const back = phone(socketUrl);
  t.onTestFinished(() => back.socket.close());
  await back.opened();
  back.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, sessionId: opening.sessionId, lastSequence: opening.sequence + 1 });
  await back.waitFor("ping");
  back.send({ kind: "command", requestId: "request-1", command });
  const again = await back.waitFor("ack");
  assert.equal(again.ok, true);
  assert.deepEqual(commands, [command], "the window ran the resent command a second time");
  assert.equal(back.messages.some((message) => message.kind === "snapshot"), false, "the phone still resumes from the view it held");
});

test("a resume with nothing to replay is still handed a frame, so the phone calls itself live at once", async (t) => {
  const { devices, socketUrl } = await harness(t);
  const code = devices.mint(Date.now());
  const first = phone(socketUrl);
  await first.opened();
  first.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await first.waitFor("paired");
  const opening = await first.waitFor("snapshot");
  first.socket.close();

  const back = phone(socketUrl);
  t.onTestFinished(() => back.socket.close());
  await back.opened();
  back.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, sessionId: opening.sessionId, lastSequence: opening.sequence });
  const ping = await back.waitFor("ping");
  assert.equal(ping.sequence, opening.sequence + 1, "the frame is numbered after what the phone already saw");
  assert.equal(back.messages.some((message) => message.kind === "snapshot"), false);
});

test("a page served through a proxy is let in by the host it was served on, and wrong codes count against the phone behind the proxy", async (t) => {
  const { socketUrl, devices } = await harness(t);
  const proxied = { origin: "https://mac.tail1234.ts.net", headers: { "x-forwarded-host": "mac.tail1234.ts.net", "x-forwarded-proto": "https", "x-forwarded-for": "100.64.0.7" } };
  const allowed = phone(socketUrl, proxied);
  t.onTestFinished(() => allowed.socket.close());
  await allowed.opened();

  const foreign = phone(socketUrl, { ...proxied, origin: "https://evil.example" });
  await assert.rejects(foreign.opened(), /403/);

  devices.mint(Date.now());
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const guess = phone(socketUrl, proxied);
    await guess.opened();
    guess.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: "WRONGONE", deviceName: "iPhone" });
    await guess.waitFor("error");
  }
  const other = phone(socketUrl, { ...proxied, headers: { ...proxied.headers, "x-forwarded-for": "100.64.0.8" } });
  t.onTestFinished(() => other.socket.close());
  await other.opened();
  other.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: devices.mint(Date.now()).code, deviceName: "iPad" });
  await other.waitFor("paired");
});

test("a phone's request is answered by the window, or by the wait running out", async () => {
  const sent: MobileRequest[] = [];
  const relay = new MobileRelay({ send: (request) => { sent.push(request); return true; } }, 40);

  const answered = relay.snapshot("session-1");
  await until(() => sent.length === 1, "the request never reached the window");
  relay.answer({ type: "mobile.response", requestId: sent[0].requestId, ok: true, result: view("first") });
  assert.deepEqual(await answered, view("first"));

  relay.answer({ type: "mobile.response", requestId: sent[0].requestId, ok: true, result: view("first") });

  const before = Date.now();
  const refused = relay.command("session-1", { type: "task.select", taskId: "task-1" });
  await until(() => sent.length === 2, "the command never reached the window");
  assert.ok((sent[1].answerBy ?? 0) >= before + 40, "the window is told when the relay stops waiting");
  relay.answer({ type: "mobile.response", requestId: sent[1].requestId, ok: false, message: "No such thread." });
  await assert.rejects(refused, /No such thread/);

  await assert.rejects(relay.snapshot("session-1"), /did not answer/);
  const closed = new MobileRelay({ send: () => false });
  await assert.rejects(closed.snapshot("session-1"), /window is not open/);

  const slow: MobileRequest[] = [];
  const transcribing = new MobileRelay({ send: (request) => { slow.push(request); return true; } }, 40, 400);
  const heard = transcribing.query("session-1", { kind: "transcribe", audio: "UklGRg==" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  transcribing.answer({ type: "mobile.response", requestId: slow[0].requestId, ok: true, result: { text: "words" } });
  assert.deepEqual(await heard, { text: "words" }, "a recording waits longer than any other request");
  await assert.rejects(transcribing.query("session-1", { kind: "directories", prefix: "/" }), /did not answer/);
  const discovering = new MobileRelay({ send: (request) => { slow.push(request); return true; } }, 40, 40, 400);
  const listed = discovering.query("session-1", { kind: "commands", taskId: "t1" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  discovering.answer({ type: "mobile.response", requestId: slow.at(-1)!.requestId, ok: true, result: { status: "available", commands: [] } });
  assert.deepEqual(await listed, { status: "available", commands: [] }, "a command list waits out an engine starting to list its skills");

  const abandoned = new MobileRelay({ send: () => true });
  const waiting = abandoned.snapshot("session-1");
  abandoned.failAll("The phone bridge was turned off.");
  await assert.rejects(waiting, /turned off/);
});

/**
 * A socket that speaks the protocol but never answers a close frame, which is what a patched client
 * would do and what a well-behaved `ws` client cannot be made to do.
 */
async function rudePhone(port: number) {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.on("error", () => undefined);
  socket.write([
    "GET /m/socket HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==",
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n"));
  await once(socket, "data");
  return {
    socket,
    send: (message: MobileClientMessage) => socket.write(clientFrame(JSON.stringify(message))),
  };
}

/** One masked text frame, which is the only shape of frame these tests send. */
function clientFrame(text: string) {
  const body = Buffer.from(text, "utf8");
  assert.ok(body.length < 126, "the test frames are short on purpose");
  const mask = randomBytes(4);
  const masked = Buffer.from(body.map((byte, index) => byte ^ mask[index % 4]!));
  return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, masked]);
}

test("every response says it may not be framed", async (t) => {
  const { origin } = await harness(t);
  for (const target of ["/m/", "/m/health", "/m/socket"]) {
    const response = await fetch(`${origin}${target}`);
    assert.equal(response.headers.get("x-frame-options"), "DENY", target);
    assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, target);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", target);
  }
});

test("a revoked phone that will not hang up is cut off rather than left issuing commands", async (t) => {
  const { devices, server, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const rude = await rudePhone(server.port ?? 0);
  rude.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "Stolen" });
  await until(() => server.sessionViews().length === 1, "the rude phone never paired");
  const device = devices.list()[0]!;

  rude.send({ kind: "command", requestId: "before", command: { type: "task.select", taskId: "task-1" } });
  await until(() => commands.length === 1, "the paired phone's command never arrived");

  devices.revoke(device.id);
  server.dropDevice(device.id);
  rude.send({ kind: "command", requestId: "after", command: { type: "task.send", taskId: "task-1", text: "rm -rf ~" } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(commands.length, 1, "a revoked phone reached the window again");
  assert.equal(server.sessionViews().length, 0);
  await until(() => rude.socket.destroyed || rude.socket.readyState === "closed", "the revoked socket was left alive");
});

test("turning the bridge off finishes even while a phone refuses to hang up", async (t) => {
  const { devices, server } = await harness(t);
  const code = devices.mint(Date.now());
  const rude = await rudePhone(server.port ?? 0);
  rude.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "Stolen" });
  await until(() => server.sessionViews().length === 1, "the rude phone never paired");

  const started = Date.now();
  await server.stop();
  assert.ok(Date.now() - started < 5_000, `stop took ${Date.now() - started}ms`);
  assert.equal(server.port, null);
});

test("a command a phone re-sends after losing its place is still only run once", async (t) => {
  const { devices, socketUrl, server, commands } = await harness(t);
  const code = devices.mint(Date.now());
  const first = phone(socketUrl);
  await first.opened();
  first.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  const paired = await first.waitFor("paired");
  const opening = await first.waitFor("snapshot");

  const command: MobileCommand = { type: "task.send", taskId: "task-1", text: "deploy to prod" };
  first.send({ kind: "command", requestId: "request-1", command });
  await until(() => commands.length === 1, "the command never reached the window");

  first.socket.close();
  await until(() => server.sessionViews()[0]?.connection === "offline", "the session never went offline");
  const behind = phone(socketUrl);
  t.onTestFinished(() => behind.socket.close());
  await behind.opened();
  behind.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token: paired.token, sessionId: opening.sessionId, lastSequence: 1 });
  const fresh = await behind.waitFor("snapshot");
  assert.notEqual(fresh.sessionId, opening.sessionId, "the phone's place was not known");

  behind.send({ kind: "command", requestId: "request-1", command });
  await until(() => behind.messages.some((message) => message.kind === "ack"), "the resend went unanswered");
  assert.deepEqual(commands, [command], "the window was asked once across two sessions");
});

test("the first view a phone is sent is whole, even one that moved before its snapshot was read", async (t) => {
  const { devices, socketUrl, server, hold } = await harness(t);
  const code = devices.mint(Date.now());
  const release = hold();
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  await client.waitFor("paired");

  server.publish(() => view("early"), server.sessionViews()[0]!.id);
  const snapshot = await client.waitFor("snapshot");
  assert.deepEqual(snapshot.view, view("early"));
  release();
  server.publish(() => view("next"), server.sessionViews()[0]!.id);
  const patch = await client.waitFor("patch");
  assert.equal(patch.sequence, snapshot.sequence + 1);
  assert.equal(client.messages.filter((message) => message.kind === "snapshot").length, 1);
});

test("what a command changed reaches the phone before the command is acknowledged, however slow the line", async (t) => {
  const { devices, socketUrl, server } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl, { autoPong: false });
  t.onTestFinished(() => client.socket.close());
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  await client.waitFor("snapshot");

  server.publish(() => view("changed"), server.sessionViews()[0]!.id);
  client.send({ kind: "command", requestId: "request-1", command: { type: "task.select", taskId: "task-1" } });
  await client.waitFor("ack");
  assert.deepEqual(client.messages.slice(-2).map((message) => message.kind), ["patch", "ack"]);
});

test("a large read reaches a phone in parts, and one from before parts whole", async (t) => {
  const { devices, socketUrl, answerQuery } = await harness(t);
  const patch = "🙂".repeat(100_000);
  answerQuery({ status: "available", patch });
  const query: MobileQuery = { kind: "diff-patch", taskId: "task-1", range: { kind: "uncommitted" }, path: "a.ts" };
  const read = async (version: number) => {
    const client = phone(socketUrl);
    t.onTestFinished(() => client.socket.close());
    await client.opened();
    client.send({ kind: "pair", version, code: devices.mint(Date.now()).code, deviceName: "iPhone" });
    await client.waitFor("snapshot");
    client.send({ kind: "query", requestId: "q1", query });
    await until(() => client.messages.some((message) => message.kind === "answer" || (message.kind === "part" && message.last)), "the read went unanswered");
    return client.messages;
  };
  const parts = (await read(MOBILE_PROTOCOL_VERSION)).filter((message) => message.kind === "part");
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.text.isWellFormed()), "a part ends in half a character");
  assert.deepEqual(JSON.parse(parts.map((part) => part.text).join("")), { status: "available", patch });
  assert.equal((await read(9)).some((message) => message.kind === "part"), false);
});

test("a command sent in parts lets others by, carries on after a drop, and is run once", async (t) => {
  const { devices, commands, socketUrl } = await harness(t);
  const first = phone(socketUrl);
  await first.opened();
  first.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: devices.mint(Date.now()).code, deviceName: "iPhone" });
  const { token } = await first.waitFor("paired");
  const opening = await first.waitFor("snapshot");
  const command: MobileCommand = { type: "task.send", taskId: "a", text: "a long one" };
  const text = JSON.stringify({ kind: "command", requestId: "upload", command });
  first.send({ kind: "part", id: "upload", at: 0, text: text.slice(0, 30), last: false });
  first.send({ kind: "command", requestId: "tap", command: { type: "task.select", taskId: "b" } });
  await first.waitFor("ack");
  first.send({ kind: "part", id: "upload", at: 30, text: text.slice(30, 40), last: false });
  first.socket.terminate();

  const second = phone(socketUrl);
  t.onTestFinished(() => second.socket.close());
  await second.opened();
  second.send({ kind: "resume", version: MOBILE_PROTOCOL_VERSION, token, sessionId: opening.sessionId, lastSequence: opening.sequence });
  second.send({ kind: "part", id: "upload", at: 30, text: text.slice(30), last: true });
  await second.waitFor("ack");
  second.send({ kind: "part", id: "upload", at: 30, text: text.slice(30), last: true });
  await until(() => second.messages.filter((message) => message.kind === "ack" && message.requestId === "upload" && message.ok).length === 2, "the repeat was not acknowledged");
  assert.deepEqual(commands, [{ type: "task.select", taskId: "b" }, command]);
});

test("sockets that never say who they are cannot be piled up without limit", async (t) => {
  const { socketUrl } = await harness(t);
  const idle = await Promise.all(Array.from({ length: MAX_PENDING_SOCKETS }, async () => {
    const client = phone(socketUrl);
    await client.opened();
    return client;
  }));
  t.onTestFinished(() => idle.forEach((client) => client.socket.close()));
  const over = phone(socketUrl);
  await assert.rejects(over.opened(), /503/);
});

test("a read is answered with what the window returned, refused with why, and never remembered", async (t) => {
  const { devices, socketUrl, queries, refuseQuery } = await harness(t);
  const code = devices.mint(Date.now());
  const client = phone(socketUrl);
  t.onTestFinished(() => client.socket.close());
  await client.opened();
  client.send({ kind: "pair", version: MOBILE_PROTOCOL_VERSION, code: code.code, deviceName: "iPhone" });
  await client.waitFor("snapshot");

  const query: MobileQuery = { kind: "diff-patch", taskId: "task-1", range: { kind: "uncommitted" }, path: "a.ts" };
  client.send({ kind: "query", requestId: "q1", query });
  const answer = await client.waitFor("answer");
  assert.deepEqual(answer, { kind: "answer", sequence: answer.sequence, requestId: "q1", ok: true, result: { status: "available", patch: "" } });

  client.send({ kind: "query", requestId: "q1", query });
  await until(() => client.messages.filter((message) => message.kind === "answer").length === 2, "the same read asked again is read again");
  assert.equal(queries.length, 2);

  refuseQuery("The checkout is gone.");
  client.send({ kind: "query", requestId: "q2", query });
  const refused = await until(() => client.messages.find((message) => message.kind === "answer" && message.requestId === "q2"), "a refusal");
  assert.deepEqual(refused, { kind: "answer", sequence: refused.sequence, requestId: "q2", ok: false, message: "The checkout is gone." });
});
