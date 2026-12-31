// A worktree folder that lost its .git link: git run inside it reaches the checkout around it, so nothing that resets,
// cleans or commits in a worktree may run there.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { freeBranch } from "./lineTrialBranch.js";
import { putChangeInWorktree, refreezeSessionChange } from "./workflow/flowChange.js";
import { writeFrozenChange } from "./workflow/flowChangeFile.js";
import { acquireWorkspace } from "./workspace/lifecycle.js";
import { resetAndReinstall } from "./workspace/reinstall.js";
import { requireOwnCheckout } from "./worktreeLegacy.js";

setDefaultTimeout(60_000);

let root: string;
let repo: string;
let tree: string;
let tip: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
const standing = () => ({
  head: git(repo, "rev-parse", "HEAD"), branch: git(repo, "symbolic-ref", "HEAD"), status: git(repo, "status", "--porcelain"),
  edited: fs.readFileSync(path.join(repo, "a.txt"), "utf8"), untracked: fs.existsSync(path.join(repo, "draft.txt")),
});

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-checkout-")));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "first\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "first");
  tip = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "second\n");
  git(repo, "commit", "-qam", "second");
  tree = (await acquireWorkspace(repo, "run", { skipSetup: true, skipHooks: true, skipPool: true })).workspace.path;
  fs.writeFileSync(path.join(repo, "a.txt"), "unsaved\n");
  fs.writeFileSync(path.join(repo, "draft.txt"), "unsaved\n");
  fs.rmSync(path.join(tree, ".git"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const HALF_MADE = "git does not see it as a checkout of its own";
const runDir = () => {
  const dir = path.join(root, "run-dir");
  fs.mkdirSync(dir, { recursive: true });
  writeFrozenChange(dir, { source: "branch", branch: "codecast/run", tip, base: tip, worktree: "run", paths: ["a.txt"], shared: [], held: [] } as never);
  return dir;
};
const uses: Record<string, () => Promise<unknown>> = {
  "moving a run's worktree to a new tip": () => resetAndReinstall(tree, tip),
  "putting a change in an earlier run's worktree": () => putChangeInWorktree(repo, "run", tree, { branch: "codecast/run", tip }, "ct-1", async () => {}),
  "taking a branch out of its worktree": () => freeBranch(repo, "run", "codecast/run", "ct-1"),
  "freezing a change again from its worktree": () => refreezeSessionChange(repo, runDir(), tree),
};

test.each(Object.keys(uses))("%s refuses, and the checkout around it is as it was", async (use) => {
  const before = standing();
  await expect(uses[use]()).rejects.toThrow(HALF_MADE);
  expect(standing()).toEqual(before);
});

test("cast ws path prints no path for it, so no script moves in there", () => {
  const run = () => spawnSync(process.execPath, [path.join(import.meta.dir, "index.ts"), "ws", "path", "run"], { cwd: repo, encoding: "utf8", env: { ...process.env, CODECAST_DIR: path.join(root, "home") } });
  const broken = run();
  expect({ status: broken.status, stdout: broken.stdout }).toEqual({ status: 1, stdout: "" });
  expect(broken.stderr).toContain(HALF_MADE);
  fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "run")}\n`);
  expect(run().stdout.trim()).toBe(tree);
});

test("a worktree of its own, a main checkout and a folder that is gone all pass", () => {
  fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "run")}\n`);
  for (const at of [tree, repo, path.join(root, "gone")]) expect(() => requireOwnCheckout(at)).not.toThrow();
});
