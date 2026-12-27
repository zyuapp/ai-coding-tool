import assert from "node:assert/strict";
import { test } from "vitest";
import { programLaunch } from "../../src/main/program-path.ts";

test("a Windows batch file goes through the command prompt with every word quoted, and a word that would end its quotes is refused", () => {
  const { args, windowsVerbatimArguments } = programLaunch("C:\\Program Files\\Code\\bin\\code.cmd", ["C:\\work & play"], "win32");
  assert.equal(args.at(-1), '""C:\\Program Files\\Code\\bin\\code.cmd" "C:\\work & play""');
  assert.equal(windowsVerbatimArguments, true);
  assert.throws(() => programLaunch("C:\\code.cmd", ['a" & calc & "'], "win32"));
  assert.deepEqual(programLaunch("C:\\code.exe", ['a"b'], "win32"), { file: "C:\\code.exe", args: ['a"b'] });
});
