import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { branchForRemovedTree } from "../workflow/runWorktree.js";
import { pruneWorktrees } from "./acquireLeftovers.js";
import { nestedKeepReason } from "./nestedTrees.js";

// A git that fails its first `fails` runs of `git worktree <command>` with `message` and is the real one otherwise, so the moment another prune removes .git/worktrees is
// hit every time. land/prune.test.ts prunes for real, several at once.
let dir: string;
const realPath = process.env.PATH;
const realGit = Bun.which("git")!;
const RACE = "fatal: Invalid path '/r/app/.git/worktrees': No such file or directory\n";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-race-")); });
afterEach(() => { process.env.PATH = realPath; fs.rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
function makeRepo(): string {
  const repo = path.join(dir, "app");
  git(dir, "init", "-q", repo);
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
  return repo;
}

function fakeGit(fails: number, message: string, command = "prune"): () => number {
  const calls = path.join(dir, "calls");
  fs.writeFileSync(calls, "");
  fs.writeFileSync(path.join(dir, "message"), message);
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh
case "$*" in *"worktree ${command}"*)
  echo x >> "${calls}"
  if [ "$(wc -l < "${calls}")" -le ${fails} ]; then cat "${dir}/message" >&2; exit 128; fi;;
esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${realPath}`;
  return () => fs.readFileSync(calls, "utf-8").split("\n").filter(Boolean).length;
}

test("a prune whose worktrees folder another prune just removed runs again", async () => {
  const repo = makeRepo();
  const calls = fakeGit(1, RACE);
  await pruneWorktrees(repo);
  expect(calls()).toBe(2);
});

test("a removed worktree's branch is freed for it to come back, though another prune got in the way", async () => {
  const repo = makeRepo();
  const tree = path.join(dir, "tree");
  git(repo, "worktree", "add", "-q", "-b", "codecast/run", tree);
  fs.rmSync(tree, { recursive: true });
  const calls = fakeGit(1, RACE);
  expect(await branchForRemovedTree(repo, "codecast/run")).toBe("free");
  expect(calls()).toBe(2);
});

// Both as git 2.39 and 2.49 said them under a real race.
for (const message of ["fatal: Invalid path '/r/app/.git/worktrees/agent1': No such file or directory\n", "fatal: failed to read .git/worktrees/agent1/commondir: No such file or directory\n"]) {
  test(`a worktree is not kept because another prune dropped an entry while git listed them (${message.slice(7, 21)})`, async () => {
    const repo = makeRepo();
    const tree = path.join(dir, "tree");
    git(repo, "worktree", "add", "-q", "--detach", tree);
    const calls = fakeGit(1, message, "list");
    expect(await nestedKeepReason(tree, repo)).toBeNull();
    expect(calls()).toBe(2);
  });
}

test("any other failure is reported at once, and one that never clears is reported in the end", async () => {
  const other = fakeGit(9, "fatal: not a git repository\n");
  await expect(pruneWorktrees(dir)).rejects.toThrow("not a git repository");
  expect(other()).toBe(1);
  const stuck = fakeGit(9, "fatal: Invalid path '/r/app/.git/worktrees/one': No such file or directory\n");
  await expect(pruneWorktrees(dir)).rejects.toThrow("Invalid path");
  expect(stuck()).toBe(5);
});
