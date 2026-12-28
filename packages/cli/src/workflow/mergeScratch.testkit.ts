import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteLanded, SCRATCH_STALE_MS, sweepScratchTrees } from "./mergeScratch";

// A repository with an origin of its own, and scratch trees in it as a Merge station leaves them behind. Used by
// mergeScratch.test.ts and mergeScratchSweep.test.ts.

export function repo() {
  const root = mkdtempSync(join(tmpdir(), "merge-scratch-"));
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@x", ...args], { cwd: root, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "start");
  // Its origin: what the default branch there holds decides which scratch trees may go.
  const origin = mkdtempSync(join(tmpdir(), "merge-scratch-origin-"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin");
  return { root, git, done: () => { for (const d of [root, origin]) rmSync(d, { recursive: true, force: true }); } };
}
export type Repo = ReturnType<typeof repo>;

export const deadPid = () => spawnSync("true").pid!;

export const BARE = { noPorts: true, skipSetup: true, skipHooks: true, skipBrowser: true };
export const KEPT = "refs/codecast/kept/codecast/";
export const at = (r: Repo, ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: r.root, encoding: "utf-8" }).stdout.trim();
export const keptRefs = (r: Repo) => r.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/codecast/kept/").split("\n").filter(Boolean);
/** A commit of `files` on whatever `dir` has checked out. */
export function commitIn(r: Repo, dir: string, files: Record<string, string>, message = "work"): string {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  r.git("-C", dir, "add", ...Object.keys(files));
  r.git("-C", dir, "commit", "-q", "-m", message);
  return r.git("-C", dir, "rev-parse", "HEAD");
}
/** Land `files` on origin's main as a commit of its own, as a squash does, and fetch it. */
export function landOnMain(r: Repo, files: Record<string, string>): string {
  const sha = commitIn(r, r.root, files, "landed");
  r.git("push", "-q", "origin", "main");
  r.git("fetch", "-q", "origin");
  return sha;
}
/** Land `sha` by a push to origin's URL, as the token push does: this checkout's origin/main does not move. */
export function landByUrl(r: Repo, sha: string): void {
  const before = at(r, "origin/main");
  r.git("push", "-q", `file://${r.git("remote", "get-url", "origin")}`, `${sha}:refs/heads/main`);
  expect(at(r, "origin/main")).toBe(before);
  noteLanded(sha);
}
/** A scratch tree a station left behind: old, its maker dead. */
export async function leftBehind(r: Repo, name = "merge-scratch-old") {
  const { acquireWorkspace } = await import("../workspace/lifecycle.js");
  const { workspace } = await acquireWorkspace(r.root, name, { ...BARE, startPoint: "HEAD", branch: `codecast/${name}`, purpose: { kind: "merge-scratch", pid: deadPid(), started_at: Date.now() - SCRATCH_STALE_MS - 60_000 } });
  const branch = `codecast/${name}`;
  const lines: string[] = [];
  return {
    path: workspace.path, name, branch, lines,
    sweep: () => sweepScratchTrees(r.root, Date.now(), (l) => lines.push(l)),
    stands: () => ({ tree: existsSync(join(workspace.path, "a.txt")), branch: at(r, `refs/heads/${branch}`) }),
  };
}
export const GONE = { tree: false, branch: "" };
/** The line a sweep leaves of `t`, removed with its branch at `sha`. */
export const removedLine = (t: { name: string; path: string; branch: string }, sha: string) => `scratch tree ${t.name} is removed from ${t.path}, branch ${t.branch} at ${sha.slice(0, 12)}`;

export const T = { timeout: 120_000 };
/** A test in a repository of its own. */
export const inRepo = (what: string, fn: (r: Repo) => Promise<void>) => test(what, async () => { const r = repo(); try { await fn(r); } finally { noteLanded(null); r.done(); } }, T);
