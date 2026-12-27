import assert from "node:assert/strict";
import { test } from "vitest";
import { pathName } from "../../src/domain/paths.ts";

test("a path's own shape decides its separator, so a project on another computer keeps its name", () => {
  assert.equal(pathName("C:\\Users\\me\\my app\\"), "my app");
  assert.equal(pathName("C:/Users/me/app"), "app");
  assert.equal(pathName("\\\\server\\share\\app"), "app");
  assert.equal(pathName("/home/me/odd\\name/"), "odd\\name");
  assert.equal(pathName("/"), undefined);
});
