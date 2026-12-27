import { temporaryDirectory } from "../../support/temporary-directory.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { shareFiles } from "../../../src/main/codex/codex-home-files.mts";

async function homes() {
  const root = await temporaryDirectory(path.join(tmpdir(), "codex-files-"));
  const source = path.join(root, "shared");
  const own = path.join(root, "private");
  await Promise.all([mkdir(source), mkdir(own)]);
  const file = (home: string) => path.join(home, "config.toml");
  return {
    source: file(source),
    own: file(own),
    share: () => shareFiles(source, own, ["config.toml"]),
    /** The way a program saves a file whole, which leaves any hard link to it behind. */
    replace: async (target: string, text: string) => { await writeFile(`${target}.new`, text); await rename(`${target}.new`, target); },
    setAside: async () => (await readdir(own)).filter((name) => name.includes(".before-sharing-")),
  };
}

test("a settings file saved whole on either side reaches the other at the next launch", async () => {
  const { source, own, share, replace, setAside } = await homes();
  await writeFile(source, "one");
  await share();
  await replace(source, "two");
  await share();
  assert.equal(await readFile(own, "utf8"), "two");
  await replace(own, "three");
  await share();
  assert.equal(await readFile(source, "utf8"), "three");
  await writeFile(source, "four");
  assert.equal(await readFile(own, "utf8"), "four", "they are one file again");
  assert.deepEqual(await setAside(), []);
});

test("the user's own file wins when both sides changed, and the other is set aside", async () => {
  const { source, own, share, replace, setAside } = await homes();
  await writeFile(source, "one");
  await share();
  await replace(source, "theirs");
  await replace(own, "ours");
  await share();
  assert.equal(await readFile(own, "utf8"), "theirs");
  assert.equal((await setAside()).length, 1);
});

test("a file the user deleted goes, and one made in the private home is handed to them", async () => {
  const { source, own, share } = await homes();
  await writeFile(own, "made here");
  await share();
  assert.equal(await readFile(source, "utf8"), "made here");
  await rm(source);
  await share();
  await assert.rejects(readFile(own), { code: "ENOENT" });
});
