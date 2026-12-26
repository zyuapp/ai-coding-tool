import assert from "node:assert/strict";
import { test, afterAll, beforeAll, vi } from "vitest";
import { closeTerminal, readTerminal, readTerminalPage, startTerminal, startTerminalHost, stopTerminalHost, terminalSnapshot, readTerminalOutput, resizeTerminal, writeTerminal } from "../../src/main/terminal-host.ts";
import type { TerminalDataEvent, TerminalText } from "../../src/contracts/ipc.ts";
import type { TerminalPage } from "../../src/contracts/terminal.ts";
import type { TerminalUpdate } from "../../src/domain/terminal.ts";
import { Terminal } from "@xterm/headless";

const loginShell = process.env.SHELL;
beforeAll(() => { if (process.platform !== "win32") process.env.SHELL = "/bin/sh"; });
afterAll(() => { if (loginShell === undefined) delete process.env.SHELL; else process.env.SHELL = loginShell; });

function host() {
  const data: TerminalDataEvent[] = [];
  const updates: TerminalUpdate[] = [];
  startTerminalHost({ onData: (event) => { data.push(event); }, onUpdate: (update) => { updates.push(update); } });
  return { data, updates };
}

/** Polls rather than sleeping a fixed time, so a slow shell fails as a timeout instead of flaking. */
async function until<T>(check: () => T | null | false | Promise<T | null | false>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

const lines = (snapshot: TerminalText | null) => {
  assert.ok(snapshot);
  return snapshot.lines.join("\n");
};

test("a terminal reload snapshot includes earlier output and marks where the live stream resumes", async (t) => {
  const { data } = host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("snapshot", process.cwd());
  writeTerminal("snapshot", "printf 'before-%s\\n' reload\r");
  await until(async () => lines(await readTerminal("snapshot", { lines: 100 })).includes("before-reload"), "the shell never printed");
  const snapshot = await terminalSnapshot("snapshot");
  assert.ok(snapshot);
  assert.equal(snapshot.sequence, data.at(-1)?.sequence);
  const restored = new Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => restored.write(snapshot.data, resolve));
    const buffer = restored.buffer.active;
    assert.match(Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true)).join("\n"), /before-reload/);
    writeTerminal("snapshot", "printf 'after-%s\\n' reload\r");
    await until(async () => lines(await readTerminal("snapshot", { lines: 100 })).includes("after-reload"), "the shell never printed again");
    const later = data.filter((event) => event.sequence > snapshot.sequence);
    assert.match(later.map((event) => event.data).join(""), /after-reload/);
  } finally { restored.dispose(); }
});

test("closing a terminal settles a pending reload snapshot", async () => {
  host();
  startTerminal("closing-snapshot", process.cwd());
  const pending = terminalSnapshot("closing-snapshot");
  closeTerminal("closing-snapshot");
  assert.equal(await pending, null);
  assert.equal(await terminalSnapshot("closing-snapshot"), null);
});

test("a shell runs what the user types, and a read returns it as plain text", async (t) => {
  const { updates } = host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-1", process.cwd());

  writeTerminal("terminal-1", "printf 'plain-%s\\n' output\r");

  const snapshot = await until(
    async () => {
      const read = await readTerminal("terminal-1", { lines: 100 });
      return lines(read).includes("plain-output") ? read : null;
    },
    "the shell never printed",
  );

  assert.equal(snapshot.omitted, 0);
  assert.equal(updates.some((update) => update.terminalId === "terminal-1" && update.status === "exited"), false);
});

test("what a read returns is what the screen shows, not the bytes that drew it", async (t) => {
  host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-2", process.cwd());

  writeTerminal("terminal-2", "printf 'progress 10%%\\rprogress 100%%\\n\\033[31mred-text\\033[0m\\n'\r");

  const snapshot = await until(
    async () => {
      const read = await readTerminal("terminal-2", { lines: 100 });
      return lines(read).includes("red-text") ? read : null;
    },
    "the shell never printed",
  );

  const text = lines(snapshot);
  assert.equal(text.includes("["), false, "escape sequences are resolved, not returned");
  assert.equal(text.includes("progress 10%\r"), false, "the overwritten progress line is gone");
  assert.match(text, /progress 100%/);
});

test("a filtered read keeps only matching lines and counts them", async (t) => {
  host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-3", process.cwd());

  writeTerminal("terminal-3", "printf 'info one\\nERROR two\\ninfo three\\nerror four\\n'\r");

  const snapshot = await until(
    async () => {
      const read = await readTerminal("terminal-3", { lines: 100, match: "error" });
      return (read?.matched ?? 0) >= 2 ? read : null;
    },
    "the shell never printed",
  );

  assert.equal(snapshot.lines.every((line) => line.toLowerCase().includes("error")), true);
  const unfiltered = await readTerminal("terminal-3", { lines: 100 });
  assert.ok(unfiltered);
  assert.ok(snapshot.lines.length < unfiltered.lines.length, "the lines that do not match are left out");
});

test("a read never returns more lines than it was asked for, and says how many it left out", async (t) => {
  host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-4", process.cwd());

  writeTerminal("terminal-4", "for i in $(seq 1 60); do echo line-$i; done\r");

  const snapshot = await until(
    async () => {
      const read = await readTerminal("terminal-4", { lines: 10 });
      return lines(read).includes("line-60") ? read : null;
    },
    "the shell never printed",
  );

  assert.equal(snapshot.lines.length, 10);
  assert.ok(snapshot.omitted > 0, "the lines the limit left out are counted");
});

test("output arrives coalesced rather than one message per write", async (t) => {
  const { data } = host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-5", process.cwd());

  writeTerminal("terminal-5", "for i in $(seq 1 300); do echo chunk-$i; done\r");
  await until(
    async () => lines(await readTerminal("terminal-5", { lines: 400 })).includes("chunk-300"),
    "the shell never printed",
  );

  const flushes = data.filter((event) => event.terminalId === "terminal-5").length;
  assert.ok(flushes < 300, `300 lines arrived in ${flushes} flushes`);
});

test("a shell that exits keeps what it printed, and closing it takes the terminal away", async (t) => {
  const { updates } = host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-6", process.cwd());

  writeTerminal("terminal-6", "echo last-word; exit 3\r");

  const exit = await until(
    async () => updates.find((update) => update.terminalId === "terminal-6" && update.status === "exited"),
    "the shell never exited",
  );
  assert.ok(exit);
  assert.equal(exit.exitCode, 3);

  const snapshot = await readTerminal("terminal-6", { lines: 100 });
  assert.match(lines(snapshot), /last-word/, "an exited shell can still be read");

  closeTerminal("terminal-6");
  assert.equal(await readTerminal("terminal-6", { lines: 100 }), null);
});

test("starting a terminal that already runs keeps the shell it has", async (t) => {
  host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("terminal-7", process.cwd());

  writeTerminal("terminal-7", "echo first-run\r");
  await until(
    async () => lines(await readTerminal("terminal-7", { lines: 100 })).includes("first-run"),
    "the shell never printed",
  );

  startTerminal("terminal-7", process.cwd());

  assert.match(lines(await readTerminal("terminal-7", { lines: 100 })), /first-run/);
});


test("remote reads wait for output, recover resized screens, and settle when a shell is closed", async (t) => {
  const { data } = host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("remote", process.cwd());
  writeTerminal("remote", "printf 'remote-%s\\n' ready\r");
  await until(async () => lines(await readTerminal("remote", { lines: 100 })).includes("remote-ready"), "initial remote output");
  const first = await readTerminalOutput("remote");
  assert.ok(first);
  assert.equal(first.kind, "snapshot");
  const pending = readTerminalOutput("remote", first.sequence);
  writeTerminal("remote", "printf 'new-%s\\n' output\r");
  const next = await pending;
  assert.ok(next);
  assert.equal(next.kind, "output");
  assert.ok(next.sequence > first.sequence);
  assert.ok(!next.data.includes("remote-ready"));
  resizeTerminal("remote", 100, 30);
  const sizeEvent = data.at(-1);
  assert.deepEqual(sizeEvent?.size, { cols: 100, rows: 30 }, "the local viewer follows a remote resize too");
  const resized = await readTerminalOutput("remote", next.sequence);
  assert.ok(resized);
  assert.equal(resized.kind, "snapshot");
  assert.equal(resized.cols, 100);
  assert.equal(resized.rows, 30);
  assert.ok(resized.sequence >= sizeEvent!.sequence);
  const closing = readTerminalOutput("remote", resized.sequence);
  closeTerminal("remote");
  assert.equal(await closing, null);
  assert.throws(() => resizeTerminal("remote", Infinity, -1), /Invalid terminal size/);
  assert.throws(() => writeTerminal("remote", "x".repeat(65_537)), /Invalid terminal input/);
});

test("a viewer that keeps what it read and adds each page holds the lines the screen does", async (t) => {
  host();
  t.onTestFinished(() => stopTerminalHost());
  startTerminal("paged", process.cwd());
  let seen: TerminalPage | undefined;
  let held: string[] = [];
  const read = async () => {
    const page = await readTerminalPage("paged", seen);
    assert.ok(page);
    held = [...(page.reset ? Array.from({ length: page.from }, () => "") : held.slice(0, page.from)), ...page.lines.map((line) => line.map((run) => run.text).join(""))];
    seen = page;
    return page;
  };
  const shows = (text: string) => until(async () => { await read(); return held.some((line) => line.trim() === text); }, text);
  writeTerminal("paged", "printf '\\033[31mred-%s\\033[0m\\n' one\r");
  await shows("red-one");
  assert.ok(seen?.lines.some((line) => line.some((run) => run.ink === "1" && run.text === "red-one")));
  writeTerminal("paged", "i=0; while [ $i -lt 60 ]; do echo row-$i; i=$((i+1)); done; echo row-end\r");
  await shows("row-end");
  assert.ok(held.includes("row-0") && held.includes("red-one"), "lines that scrolled away between two reads still arrive");
  assert.equal((await read()).reset, false);
  writeTerminal("paged", "printf '\\033[3J\\033[2J\\033[H'; i=0; while [ $i -lt 90 ]; do echo new-$i; i=$((i+1)); done; echo new-end\r");
  await shows("new-end");
  assert.ok(!held.includes("row-0") && held.includes("new-0"), "a wiped history takes the lines a viewer held with it");
  writeTerminal("paged", "i=0; while [ $i -lt 5200 ]; do echo fill-$i; i=$((i+1)); done; echo fill-end\r");
  await shows("fill-end");
  await read();
  assert.deepEqual((await read()).lines, [], "nothing printed is nothing to send");
  writeTerminal("paged", "i=0; while [ $i -lt 60 ]; do echo late-$i; i=$((i+1)); done; echo late-end\r");
  let sent = 0;
  await until(async () => { const page = await read(); sent += page.reset ? Infinity : page.lines.length; return held.some((line) => line.trim() === "late-end"); }, "late-end");
  assert.ok(sent < 400, "a full history sends only what changed");
  assert.deepEqual(held.slice(held.lastIndexOf("late-0"), held.lastIndexOf("late-end") + 1), [...Array.from({ length: 60 }, (_, index) => `late-${index}`), "late-end"]);
  assert.equal(held.filter((line) => line === "fill-5199").length, 1, "lines keep their place as the oldest are dropped");
});

test("a shell takes a phone's size while the phone reads it, then the one its window last asked for", async (t) => {
  const { data } = host();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  t.onTestFinished(() => { stopTerminalHost(); vi.useRealTimers(); });
  startTerminal("fitted", process.cwd());
  const read = async (cols: number, by: string) => (await readTerminalPage("fitted", undefined, { cols, rows: 20, by }))?.cols;
  assert.equal(await read(40, "phone"), 40);
  assert.equal(await read(44, "phone"), 44, "a phone that turned");
  assert.equal(await read(60, "another"), 44, "a second phone waits its turn");
  resizeTerminal("fitted", 100, 30);
  assert.deepEqual(data.at(-1)?.size, { cols: 44, rows: 20 }, "the window is told the size the shell still has");
  await vi.advanceTimersByTimeAsync(8_100);
  assert.partialDeepStrictEqual(await terminalSnapshot("fitted"), { cols: 100, rows: 30 });
});
