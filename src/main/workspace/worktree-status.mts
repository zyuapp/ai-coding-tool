import type { WorktreeStatus } from "../../domain/worktree.js";
import { git } from "./git.mjs";

/** A rename occupies two NUL-delimited records but represents one changed file. */
function countChangedFiles(output: string) {
  const records = output.split("\0");
  let count = 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    count++;
    if (/[RC]/.test(record.slice(0, 2))) index++;
  }
  return count;
}

/** The branch `name` points at, as a full ref, or null when it points at none. */
async function branchAt(root: string, name: string) {
  return (await git(root, ["symbolic-ref", "--quiet", name], undefined, 5_000).catch(() => "")).trim() || null;
}

/** How many of the checkout's commits `commit` lacks, or null when Git cannot say. One cherry-picked or rebased onto it is there. */
async function commitsAhead(root: string, commit: string): Promise<number | null> {
  const count = async (...range: string[]) => {
    const output = await git(root, ["rev-list", "--count", ...range, "--"], undefined, 5_000).catch(() => "");
    return /^\d+$/.test(output.trim()) ? Number(output.trim()) : null;
  };
  return await count("HEAD", "--not", commit) && count("--right-only", "--cherry-pick", `${commit}...HEAD`);
}

/**
 * Compares the checkout with the first branch that holds everything it does: the default branch as
 * last fetched, that branch here, or the one the project itself is on. With none, the first of them there is.
 */
async function comparison(root: string, repository: string): Promise<WorktreeStatus["comparison"]> {
  const [remote, project] = await Promise.all([branchAt(root, "refs/remotes/origin/HEAD"), branchAt(repository, "HEAD")]);
  const candidates = new Set([
    remote, "refs/remotes/origin/main", "refs/remotes/origin/master",
    remote?.replace(/^refs\/remotes\/origin\//, "refs/heads/"), "refs/heads/main", "refs/heads/master", project,
  ]);
  let nearest: WorktreeStatus["comparison"] = null;
  for (const ref of candidates) {
    if (!ref) continue;
    const commit = await git(root, ["rev-parse", "--verify", `${ref}^{commit}`], undefined, 5_000).catch(() => null);
    if (!commit) continue;
    const ahead = await commitsAhead(root, commit.trim());
    if (ahead === null) continue;
    const compared = { branch: ref.replace(/^refs\/(heads|remotes)\//, ""), ahead };
    if (ahead === 0) return compared;
    nearest ??= compared;
  }
  return nearest;
}

/** Where the checkout at `root` stands against `repository`, the project it was linked from. */
export async function readWorktreeStatus(root: string, repository: string): Promise<WorktreeStatus> {
  const [changedFiles, compared] = await Promise.all([
    git(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], undefined, 5_000)
      .then(countChangedFiles, () => null),
    comparison(root, repository),
  ]);
  return { changedFiles, comparison: compared };
}
