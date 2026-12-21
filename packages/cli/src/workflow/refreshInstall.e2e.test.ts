// End to end (ct-114952): a change run's worktree installs dependencies once, at setup, and later rounds reset it onto
// a newer tip. ct-114906's run failed Check and Local CI on "Cannot find module 'jpeg-js'" after main added that
// dependency under it. Each reset installs again, with the workspace's own install step, when what an install reads
// changed since the last install, and does nothing when it did not. Real git and real workspaces; the install step
// appends a line to a log outside the tree, so the log's length is the number of installs.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { putChangeInWorktree, refreezeSessionChange, writeFrozenChange } from "./flowChange";
import { acquireWorkspace } from "../workspace/lifecycle";
import { readState } from "../workspace/contract";
import { reinstallWorkspace } from "../workspace/reinstall";
import { ENV, git, sandbox, useSandbox, write } from "./carry.testkit";

useSandbox();

const installs = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).length : 0);
const manifest = (log: string) => `[setup]\ninstall = ["echo installed >> ${log}"]\n`;

/** Commit `files` onto `onto` in `repo` without moving any checkout, returning the new commit. */
function commitOnto(repo: string, onto: string, files: Record<string, string>, message: string): string {
  const scratch = path.join(sandbox, `scratch-${Math.random().toString(36).slice(2, 8)}`);
  git(repo, "worktree", "add", "--quiet", "--detach", scratch, onto);
  for (const [f, text] of Object.entries(files)) write(scratch, f, text);
  git(scratch, "add", "-A");
  git(scratch, "commit", "--quiet", "-m", message);
  const sha = git(scratch, "rev-parse", "HEAD");
  git(repo, "worktree", "remove", "--force", scratch);
  return sha;
}

describe("a run's worktree after a reset", () => {
  test("a change frozen again onto a main that changed bun.lock installs again in the reused worktree; one onto a main that did not, does not", async () => {
    const here = path.join(sandbox, "here-put");
    const log = path.join(sandbox, "installs-put.log");
    fs.mkdirSync(here);
    git(here, "init", "-q", "-b", "main");
    write(here, ".codecast/workspace.toml", manifest(log));
    write(here, ".gitignore", ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
    write(here, "package.json", "{}\n");
    write(here, "bun.lock", "lock 1\n");
    git(here, "add", "-A");
    git(here, "commit", "-qm", "base");
    const branch = "ct-1-change";
    const slug = "change-ct-1";
    const put = async (tip: string) => {
      const earlier = readState(here, slug)?.path;
      await putChangeInWorktree(here, slug, earlier && fs.existsSync(earlier) ? earlier : null, { branch, tip }, "ct-1", async () => {
        await acquireWorkspace(here, slug, { branch, skipPool: true });
      });
      const tree = readState(here, slug)!.path;
      expect(git(tree, "rev-parse", "HEAD")).toBe(tip);
      return tree;
    };

    // The first round makes the workspace: its setup installs once.
    const first = commitOnto(here, "main", { "a.txt": "change\n" }, "change");
    git(here, "branch", branch, first);
    const tree = await put(first);
    expect(installs(log)).toBe(1);

    // Main adds a dependency; the change is frozen again onto it, into the same worktree.
    const withDep = commitOnto(here, "main", { "bun.lock": "lock 2: jpeg-js\n" }, "add jpeg-js");
    git(here, "update-ref", "refs/heads/main", withDep);
    await put(commitOnto(here, withDep, { "a.txt": "change\n" }, "change"));
    expect(fs.readFileSync(path.join(tree, "bun.lock"), "utf-8")).toBe("lock 2: jpeg-js\n");
    expect(installs(log)).toBe(2);

    // Main moves again, the lockfile untouched: no install.
    const noDep = commitOnto(here, "main", { "b.txt": "other\n" }, "other work");
    git(here, "update-ref", "refs/heads/main", noDep);
    await put(commitOnto(here, noDep, { "a.txt": "change\n" }, "change"));
    expect(installs(log)).toBe(2);
  }, 180_000);

  test("a branch's fix rebased onto a main that changed bun.lock installs again at the refreeze; a fix that leaves it alone does not", async () => {
    const origin = path.join(sandbox, "origin-refreeze.git");
    const here = path.join(sandbox, "here-refreeze");
    const there = path.join(sandbox, "there-refreeze");
    const log = path.join(sandbox, "installs-refreeze.log");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "--quiet", origin, here], { env: { ...process.env, ...ENV } });
    write(here, ".codecast/workspace.toml", manifest(log));
    write(here, ".gitignore", ".codecast/logs/\n");
    write(here, "package.json", "{}\n");
    write(here, "bun.lock", "lock 1\n");
    write(here, "a.txt", "a\n");
    git(here, "add", "-A");
    git(here, "commit", "--quiet", "-m", "base");
    git(here, "push", "--quiet", "origin", "HEAD:main", "HEAD:refs/heads/feat");
    git(here, "fetch", "--quiet", "origin");
    git(here, "branch", "feat", "origin/feat");
    const worktree = path.join(sandbox, "run-wt-refreeze");
    git(here, "worktree", "add", "--quiet", worktree, "feat");
    const base = git(here, "rev-parse", "feat");
    const runDir = path.join(sandbox, "run-dir-refreeze");
    fs.mkdirSync(runDir, { recursive: true });
    writeFrozenChange(runDir, { source: "branch", session: "jx7aaaa", base, tip: base, remote_tip: base, branch: "feat", worktree: "run-wt-refreeze", paths: [], shared: [], held: [] } as any);
    // The worktree's setup install, as acquiring the workspace runs it.
    await reinstallWorkspace(worktree, { stream: null });
    expect(installs(log)).toBe(1);

    // Main adds a dependency, and the session rebases the branch onto it from another machine.
    execFileSync("git", ["clone", "--quiet", origin, there], { env: { ...process.env, ...ENV } });
    write(there, "bun.lock", "lock 2: jpeg-js\n");
    git(there, "commit", "--quiet", "-am", "add jpeg-js");
    git(there, "push", "--quiet", "origin", "main");
    git(there, "switch", "--quiet", "-c", "feat");
    write(there, "a.txt", "fixed on the new main\n");
    git(there, "commit", "--quiet", "-am", "fix");
    git(there, "push", "--quiet", "--force", "origin", "feat");
    const rebased = await refreezeSessionChange(here, runDir, worktree);
    expect(rebased.change.tip).toBe(git(there, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(worktree, "bun.lock"), "utf-8")).toBe("lock 2: jpeg-js\n");
    expect(installs(log)).toBe(2);

    // The next fix touches only the change's own file: no install.
    write(there, "a.txt", "fixed again\n");
    git(there, "commit", "--quiet", "-am", "fix again");
    git(there, "push", "--quiet", "origin", "feat");
    const again = await refreezeSessionChange(here, runDir, worktree);
    expect(again.change.tip).toBe(git(there, "rev-parse", "HEAD"));
    expect(installs(log)).toBe(2);
  }, 180_000);
});
