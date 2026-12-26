import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { useAttachmentsDirectory } from "../../src/main/attachment-store.ts";
import { readThreadFile, saveSentFile } from "../../src/main/thread-files.ts";
import { temporaryDirectory } from "../support/temporary-directory.mts";

test("a file outside the thread's folders is read only when a message named it", async () => {
  const root = await temporaryDirectory(path.join(os.tmpdir(), "aicodingtool-files-"));
  const outside = path.join(await temporaryDirectory(path.join(os.tmpdir(), "aicodingtool-files-out-")), "secret.txt");
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "math.js"), "export {};\n");
  await writeFile(outside, "secret");
  await writeFile(path.join(root, "app.bin"), Buffer.from([1, 0, 2]));

  assert.partialDeepStrictEqual(await readThreadFile([root], "src/math.js", false), { status: "text", text: "export {};\n" });
  assert.partialDeepStrictEqual(await readThreadFile([root], "app.bin", false), { status: "binary", bytes: 3 });
  await assert.rejects(readThreadFile([root], outside, false), /outside this thread's folder/);
  assert.partialDeepStrictEqual(await readThreadFile([root], outside, true), { status: "text", text: "secret" });
});

test("a long file is cut at a line's end", async () => {
  const root = await temporaryDirectory(path.join(os.tmpdir(), "aicodingtool-files-"));
  await writeFile(path.join(root, "long.txt"), `${"é".repeat(99)}\n`.repeat(4_000));
  const read = await readThreadFile([root], "long.txt", false);
  assert.ok(read.status === "text" && read.truncated);
  assert.equal(read.text.split("\n").at(-1), "é".repeat(99));
});

test("a sent file keeps its name and never lands outside its own folder", async () => {
  const data = await temporaryDirectory(path.join(os.tmpdir(), "aicodingtool-files-"));
  useAttachmentsDirectory(data);
  const first = await saveSentFile("../../../notes.md", Buffer.from("one").toString("base64"));
  const second = await saveSentFile("notes.md", Buffer.from("two").toString("base64"));
  assert.equal(path.basename(first), "notes.md");
  assert.ok(first.startsWith(path.join(data, "attachments", "files")));
  assert.deepEqual([await readFile(first, "utf8"), await readFile(second, "utf8")], ["one", "two"]);
});
