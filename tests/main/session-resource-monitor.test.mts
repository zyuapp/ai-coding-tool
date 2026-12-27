import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionResourceMonitor, parseProcessSamples, type ProcessSample } from "../../src/main/session-resource-monitor.mts";
import { availableMacMemory } from "../../src/main/system-memory.mts";
import { parseWindowsProcesses } from "../../src/main/windows-processes.mts";
import { pressureLine, unsafeMemory } from "../../src/domain/session-resources.ts";

const GiB = 1024 ** 3;
const row = (pid: number, parent: number, bytes = GiB, born = "Fri Nov 13 12:00:00 2026"): ProcessSample => ({ pid, parent, bytes, born });

test("only system pressure stops a thread: critical headroom at once, sustained pressure when it holds a large share", () => {
  const total = 32 * GiB, line = pressureLine(total), MiB = 1024 ** 2;
  const build = [0, 5000, 10000, 15000].map((at, i) => ({ at, bytes: (4 + i * 4) * GiB, available: line + 1 }));
  assert.equal(unsafeMemory(build, total), undefined, "fast growth past a quarter of memory with headroom left");
  const pressured = build.map(sample => ({ ...sample, available: line - 1 }));
  assert.equal(unsafeMemory(pressured, total), "pressure");
  assert.equal(unsafeMemory(pressured.slice(1), total), undefined, "a brief dip is tolerated");
  assert.equal(unsafeMemory(pressured.map((s, i) => i === 2 ? { ...s, available: line } : s), total), undefined);
  assert.equal(unsafeMemory(pressured.map((s, i) => i === 0 ? { ...s, bytes: total / 8 - 1 } : s), total), undefined, "a small thread is not the cause");
  assert.equal(unsafeMemory([{ at: 0, bytes: 64 * MiB, available: 255 * MiB }], total), "critical");
  assert.equal(unsafeMemory([{ at: 0, bytes: 63 * MiB, available: 0 }], total), undefined);
});

test("OS samples include birth identity and reclaimable macOS pages; malformed input cannot imply pressure", () => {
  assert.deepEqual(parseProcessSamples(" 100 10 1024 Fri Nov 13 12:00:00 2026\n nonsense\n"), [row(100, 10, 1024 ** 2)]);
  assert.equal(availableMacMemory('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive: 20.\nPages speculative: 5.\n'), 35 * 16384);
  assert.equal(availableMacMemory("Pages free: 0."), Infinity);
});

test("a Windows parent younger than its child is another program with a reused id", () => {
  const parents = parseWindowsProcesses("100 4 10 638000000000000001\r\n200 100 10 638000000000000002\r\n300 200 10 638000000000000001\r\n").map(({ pid, parent }) => [pid, parent]);
  assert.deepEqual(parents, [[100, 4], [200, 100], [300, 0]]);
});

test("a stopped owner includes reparented children, never reused PIDs or another thread, and cleanup is verified", async () => {
  let now = 0;
  let rows = [row(101, 1, GiB / 2), row(102, 101, GiB / 2), row(201, 1, 1)];
  const stopped: string[] = [], changes: string[] = [], signals: Array<[number, string]> = [];
  const monitor = new SessionResourceMonitor({ read: async () => rows, now: () => now, memory: () => ({ total: 4 * GiB, available: 300 * 1024 ** 2 }), stop: (taskId) => { stopped.push(taskId); }, changed: (taskId, stop) => { changes.push(`${taskId}:${stop.cleanup}`); }, signal: (pid, signal) => { signals.push([pid, signal]); } });
  try {
    monitor.receive({ type: "session.process", taskId: "a", sessionId: "one", pid: 101 });
    monitor.receive({ type: "session.process", taskId: "b", sessionId: "two", pid: 201 });
    for (now = 0; now <= 15000; now += 5000) await monitor.sample();
    assert.deepEqual(stopped, ["a"]);
    rows = [row(101, 1, 1, "Fri Nov 13 12:01:00 2026"), row(102, 1, GiB / 2), row(201, 1, 1)];
    now = 20000;
    await monitor.sample();
    assert.deepEqual(signals, [[102, "SIGKILL"]]);
    rows = rows.filter(r => r.pid !== 102);
    now = 25000;
    await monitor.sample();
    assert.deepEqual(changes, ["a:complete"]);
    assert.deepEqual(stopped, ["a"]);
  } finally { monitor.close(); }
});

test("enabling protection restarts the pressure window; one owner stops at a time until cleanup gives up", async () => {
  let now = 0;
  const stops: string[] = [];
  const monitor = new SessionResourceMonitor({ read: async () => [row(101, 1, GiB), row(201, 1, GiB / 2)], now: () => now, memory: () => ({ total: 4 * GiB, available: 300 * 1024 ** 2 }), stop: taskId => { stops.push(taskId); }, changed() {}, signal() {} });
  try {
    monitor.setEnabled(false);
    for (const [taskId, pid] of [["a", 101], ["b", 201]] as const) monitor.receive({ type: "session.process", taskId, sessionId: taskId, pid });
    for (now = 0; now <= 20000; now += 5000) await monitor.sample();
    monitor.setEnabled(true);
    await monitor.sample();
    assert.deepEqual(stops, []);
    for (let i = 0; i < 3; i++) { now += 5000; await monitor.sample(); }
    assert.deepEqual(stops, ["a"]);
    now += 5000;
    await monitor.sample();
    assert.deepEqual(stops, ["a"], "do not stop a second owner while waiting for cleanup");
    now += 15000;
    await monitor.sample();
    assert.deepEqual(stops, ["a", "b"], "an owner that cannot be killed stops deferring");
  } finally { monitor.close(); }
});

test("the recovery journal cleans only matching old process identities, independently of the setting", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "aic-memory-"));
  const journal = path.join(folder, "processes.json");
  let now = 0;
  let rows = [row(101, 1, 1), row(102, 101, 1)];
  const signals: number[] = [];
  const options = { journal, read: async () => rows, now: () => now, memory: () => ({ total: 4 * GiB, available: GiB }), stop() {}, changed() {}, signal(pid: number) { signals.push(pid); } };
  const first = new SessionResourceMonitor(options);
  first.receive({ type: "session.process", taskId: "a", sessionId: "old", pid: 101 });
  await first.sample();
  first.close();
  assert.match(await readFile(journal, "utf8"), /old/);
  rows = [row(101, 1, 1, "Fri Nov 13 12:01:00 2026"), row(102, 1, 1)];
  const second = new SessionResourceMonitor(options);
  try {
    second.setEnabled(false);
    await second.sample();
    now = 6000;
    await second.sample();
    assert.deepEqual(signals, [102]);
    rows = [];
    await second.sample();
    await second.beforeStart("a");
    assert.equal(await readFile(journal, "utf8"), "[]");
  } finally { second.close(); await rm(folder, { recursive: true, force: true }); }
});

test("real process sampling kills a runaway subtree and leaves an independent session alive", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { readProcessSamples } = await import("../../src/main/session-resource-monitor.mts");
  const healthy = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const hog = spawn(process.execPath, ["-e", `
    const {spawn}=require('node:child_process');
    global.hold=Buffer.alloc(96*1024*1024,1);
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    process.on('SIGTERM',()=>{});
    process.send({child:child.pid});
    setInterval(()=>{},1000);
  `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  let now = 0;
  let descendant: number | undefined;
  const stops: string[] = [], clean: string[] = [];
  const monitor = new SessionResourceMonitor({ read: readProcessSamples, now: () => now, memory: () => ({ total: 4 * GiB, available: 0 }), stop: taskId => { stops.push(taskId); }, changed: (taskId, stop) => { clean.push(`${taskId}:${stop.cleanup}`); } });
  try {
    const [message] = await once(hog, "message") as [{ child: number }];
    descendant = message.child;
    monitor.receive({ type: "session.process", taskId: "runaway", sessionId: "hog", pid: hog.pid! });
    monitor.receive({ type: "session.process", taskId: "healthy", sessionId: "healthy", pid: healthy.pid! });
    await monitor.sample();
    assert.deepEqual(stops, ["runaway"]);
    const exited = once(hog, "exit");
    now = 6000;
    await monitor.sample();
    await exited;
    await monitor.sample();
    assert.deepEqual(clean, ["runaway:complete"]);
    assert.equal(healthy.exitCode, null);
    assert.equal(healthy.signalCode, null);
    assert.equal((await readProcessSamples()).some(row => row.pid === descendant), false);
  } finally {
    monitor.close();
    hog.kill("SIGKILL"); healthy.kill("SIGKILL");
    if (descendant) { try { process.kill(descendant, "SIGKILL"); } catch {} }
  }
});

test("resume waits through a transient cleanup sampling failure", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "aic-memory-retry-"));
  const journal = path.join(folder, "processes.json");
  await writeFile(journal, JSON.stringify([{ taskId: "a", sessionId: "old", known: [[101, "Fri Nov 13 12:00:00 2026"]] }]));
  let reads = 0;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const monitor = new SessionResourceMonitor({ journal, read: async () => { if (++reads === 1) throw new Error("temporary ps timeout"); return []; }, memory: () => ({ total: 4 * GiB, available: GiB }), stop() {}, changed() {} });
  try {
    await monitor.beforeStart("a");
    assert.ok(reads >= 2);
  } finally { monitor.close(); errors.mockRestore(); await rm(folder, { recursive: true, force: true }); }
});
