import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { promisify } from "node:util";
import { parseRepository } from "../../../src/domain/repository.ts";
import { projectFolder } from "../../../src/main/project-folder.mts";
import { cloneFailure, cloneRepository } from "../../../src/main/workspace/clone.mts";

const scratch: string[] = [];
async function temporaryDirectory() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "aicodingtool-clone-")));
  scratch.push(directory);
  return directory;
}
afterAll(async () => { for (const directory of scratch) await rm(directory, { recursive: true, force: true }); });

/** A repository on this disk, which only a test may clone. */
async function origin(root: string) {
  const run = (...args: string[]) => promisify(execFile)("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root });
  await run("init", "-q");
  await writeFile(path.join(root, "README"), "hello");
  await run("add", ".");
  await run("commit", "-qm", "first");
  return { url: `file://${root}`, name: "origin", host: "localhost" };
}
const LOCAL = { protocols: "file" };

test("a repository is named as owner/name or by an https or ssh address, and nothing else reaches git", () => {
  const url = (text: string) => { const read = parseRepository(text); return "error" in read ? null : [read.url, read.name]; };
  assert.deepEqual(url("acme/tools"), ["https://github.com/acme/tools", "tools"]);
  assert.deepEqual(url(" https://github.com/acme/tools.git/ "), ["https://github.com/acme/tools.git", "tools"]);
  assert.deepEqual(url("git@github.com:acme/tools.git"), ["git@github.com:acme/tools.git", "tools"]);
  assert.deepEqual(url("ssh://git@host.test:2222/acme/tools"), ["ssh://git@host.test:2222/acme/tools", "tools"]);
  for (const text of [
    "--upload-pack=touch /tmp/x", "-u/tools", "ext::sh -c touch% /tmp/x", "file:///etc", "/etc/repo", "../repo", "http://host.test/a/b", "git://host.test/a/b",
    "https://github.com/acme/..", "ssh://-oProxyCommand=x/a/b", "git@-oProxyCommand=x:a/b", "-x@host.test:a/b", "https://host.test/a b", "https://host.test/", "https://host.test/a/$(id)", "a/b/c",
  ]) assert.equal(url(text), null, text);
  for (const text of ["https://me:secret@github.com/acme/tools", "https://ghp_secret@github.com/acme/tools"]) {
    const read = parseRepository(text);
    assert.ok("error" in read && /password or token/.test(read.error) && !read.error.includes("secret"));
  }
});

test("a clone goes into a new or empty folder, and never into one that holds anything", async () => {
  const root = await temporaryDirectory();
  await mkdir(path.join(root, "origin"));
  const repository = await origin(path.join(root, "origin"));
  const fresh = path.join(root, "deep", "$(touch pwned) -x");
  await cloneRepository(repository, fresh, LOCAL);
  assert.equal(await readFile(path.join(fresh, "README"), "utf8"), "hello");
  assert.deepEqual((await readdir(root)).sort(), ["deep", "origin"]);

  await mkdir(path.join(root, "empty"));
  await cloneRepository(repository, path.join(root, "empty"), LOCAL);
  const held = path.join(root, "held");
  await mkdir(held);
  await writeFile(path.join(held, "mine"), "keep");
  await assert.rejects(cloneRepository(repository, held, LOCAL), /not empty/);
  assert.deepEqual(await readdir(held), ["mine"]);

  await assert.rejects(cloneRepository(repository, path.join(root, "blocked")), /could not be cloned/, "only https and ssh are allowed unless a test says otherwise");
  const twice = await Promise.allSettled([cloneRepository(repository, path.join(root, "twice"), LOCAL), cloneRepository(repository, path.join(root, "twice"), LOCAL)]);
  assert.deepEqual(twice.map((result) => result.status), ["fulfilled", "rejected"]);
});

test("a clone that hangs is stopped along with whatever it started, and leaves nothing behind", async () => {
  const root = await temporaryDirectory();
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "ssh"), `#!/bin/sh\necho $$ > '${root}/pid'\nexec sleep 60\n`);
  await chmod(path.join(bin, "ssh"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    await assert.rejects(cloneRepository({ url: "git@host.test:a/b", name: "b", host: "host.test" }, path.join(root, "b"), { timeoutMs: 500 }), /took too long/);
  } finally {
    process.env.PATH = before;
  }
  const pid = Number(await readFile(path.join(root, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), "ssh is gone too");
  assert.deepEqual((await readdir(root)).sort(), ["bin", "pid"]);
});

test("a failed clone says what to do about it and never repeats a secret", () => {
  const github = { url: "https://github.com/acme/tools", host: "github.com" };
  const say = (stderr: string, repository = github) => cloneFailure(repository, { stderr });
  assert.match(say("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /gh auth login/);
  assert.match(say("ERROR: Repository not found.\nfatal: Could not read from remote repository."), /no access/);
  assert.match(say("git@host.test: Permission denied (publickey).", { url: "git@host.test:a/b", host: "host.test" }), /access to host\.test/);
  assert.match(say("fatal: unable to access 'x': Could not resolve host: github.com"), /could not be reached/);
  assert.match(say("Host key verification failed."), /does not know github\.com/);
  assert.match(say("fatal: could not create work tree dir '/root/x': Permission denied"), /could not create work tree dir/, "a folder that cannot be written is not a missing sign-in");
  assert.doesNotMatch(say("fatal: odd reply from https://me:hunter2@github.com/acme/tools using ghp_abc123 github_pat_def456"), /hunter2|abc123|def456/);
});

test("a missing folder is made only when asked, and never among the app's own checkouts", async () => {
  const root = await temporaryDirectory();
  const wanted = path.join(root, "new", "app");
  await assert.rejects(projectFolder(wanted, []), /There is no folder/);
  assert.equal(await projectFolder(wanted, [], { create: true }), wanted);
  assert.deepEqual(await readdir(wanted), [".git"], "a repository from the start");
  for (const add of [{ create: true as const }, { clone: "acme/tools" }]) await assert.rejects(projectFolder(path.join(root, "trees", "x"), [path.join(root, "trees")], add), /checkout this app made/);
  assert.deepEqual(await readdir(root), ["new"]);
});
