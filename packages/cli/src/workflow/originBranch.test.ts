// A branch run through a flow on a machine that never had it locally (pushed
// from another device) starts from origin's tip, never from this checkout's
// HEAD: a branch made from HEAD holds none of the change, and the ship step's
// rebase then reads it as already landed.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { branchHead, fetchBranch, landsBranch, nothingBeyondMain, originHeld, UnpushedCommitsError } from "./originBranch";
import { parseWorkflowSource } from "./parser";
import { resolveWorkflowSource } from "./templates";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: ENV }).trim();
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-branch-head-")));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function world() {
  const origin = path.join(sandbox, `origin-${Math.random().toString(36).slice(2)}`);
  const other = `${origin}-other`;
  const here = `${origin}-here`;
  git(sandbox, "init", "-q", "--bare", "-b", "main", origin);
  git(sandbox, "clone", "-q", origin, other);
  fs.writeFileSync(path.join(other, "a.txt"), "base\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "base");
  git(other, "push", "-q", "origin", "HEAD:main");
  git(sandbox, "clone", "-q", origin, here);
  git(other, "checkout", "-q", "-b", "ashot/feature");
  fs.writeFileSync(path.join(other, "a.txt"), "change\n");
  git(other, "commit", "-q", "-am", "the change");
  git(other, "push", "-q", "origin", "ashot/feature");
  return { other, here, tip: git(other, "rev-parse", "HEAD") };
}

describe("branchHead", () => {
  test("a branch only on origin starts from origin's tip, and becomes a local branch there", async () => {
    const { here, tip } = world();
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: tip, remote_tip: tip });
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(tip);
    expect(git(here, "rev-parse", "HEAD")).not.toBe(tip);
  });

  test("a local branch with commits of its own keeps them", async () => {
    const { here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "checkout", "-q", "-b", "ashot/feature", tip);
    fs.writeFileSync(path.join(here, "b.txt"), "mine\n");
    git(here, "add", "b.txt");
    git(here, "commit", "-q", "-m", "mine");
    const local = git(here, "rev-parse", "HEAD");
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: local, remote_tip: tip });
  });

  test("a local branch behind origin starts from origin's tip", async () => {
    const { here, tip } = world();
    git(here, "branch", "ashot/feature", "HEAD");
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: tip, remote_tip: tip });
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(tip);
  });

  // ct-102399: the session rebased the branch in another worktree and force-pushed it; this checkout's branch still
  // pointed at the copy it had pushed before. The run froze that stale copy and its PR station stopped it.
  test("a local branch origin was force-pushed past starts from origin's rewritten tip", async () => {
    const { other, here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "branch", "ashot/feature", tip);
    git(other, "commit", "-q", "--amend", "-m", "the change, rebased");
    git(other, "push", "-q", "--force", "origin", "ashot/feature");
    const rewritten = git(other, "rev-parse", "HEAD");
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: rewritten, remote_tip: rewritten });
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(rewritten);
  });

  // PR #303 review: a branch someone has checked out must not move under them, or their tree shows the author's
  // rebase as a staged revert. Only the run's own earlier tree, which the run resets to the change, may move.
  const rewritten = () => {
    const { other, here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "branch", "ashot/feature", tip);
    git(other, "commit", "-q", "--amend", "-m", "the change, rebased");
    git(other, "push", "-q", "--force", "origin", "ashot/feature");
    const tree = `${here}-tree`;
    git(here, "worktree", "add", "-q", tree, "ashot/feature");
    return { here, tip, tree, rebased: git(other, "rev-parse", "HEAD") };
  };

  test("a branch checked out in another worktree keeps its head, and that checkout is untouched", async () => {
    const { here, tip, tree, rebased } = rewritten();
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: tip, remote_tip: rebased });
    expect(git(tree, "rev-parse", "HEAD")).toBe(tip);
    expect(git(tree, "status", "--porcelain")).toBe("");
  });

  test("a branch checked out only in the run's own earlier tree moves to origin's rewritten tip", async () => {
    const { here, tree, rebased } = rewritten();
    expect(await branchHead(here, "ashot/feature", tree)).toEqual({ head: rebased, remote_tip: rebased });
  });

  // PR #303 review: a branch rewound on purpose here (not yet force-pushed) keeps its head; fast-forwarding it to
  // origin would bring back the commit it dropped.
  test("a local branch rewound off origin's tip keeps its head", async () => {
    const { here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "checkout", "-q", "-b", "ashot/feature", tip);
    git(here, "reset", "-q", "--hard", "HEAD~1");
    const rewound = git(here, "rev-parse", "HEAD");
    git(here, "checkout", "-q", "--detach");
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: rewound, remote_tip: tip });
  });

  test("a local commit origin never held keeps the local branch when origin was rewritten too", async () => {
    const { other, here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "checkout", "-q", "-b", "ashot/feature", tip);
    fs.writeFileSync(path.join(here, "b.txt"), "mine\n");
    git(here, "add", "b.txt");
    git(here, "commit", "-q", "-m", "mine, never pushed");
    const local = git(here, "rev-parse", "HEAD");
    git(other, "commit", "-q", "--amend", "-m", "the change, rebased");
    git(other, "push", "-q", "--force", "origin", "ashot/feature");
    expect((await branchHead(here, "ashot/feature")).head).toBe(local);
  });

  test("a branch nowhere is empty, not its own name", async () => {
    const { here } = world();
    expect((await branchHead(here, "nobody/branch")).head).toBe("");
  });
});

// A run started here (branchHead) and one placed on another machine (fetchBranch) judge the same stale branch alike,
// however many times the branch was pushed since.
describe("a tip origin's branch once held", () => {
  function pushedOften() {
    const { other, here, tip } = world();
    git(here, "fetch", "-q", "origin", "+refs/heads/ashot/feature:refs/remotes/origin/ashot/feature");
    git(here, "branch", "ashot/feature", tip);
    const tree = git(other, "rev-parse", "HEAD^{tree}");
    const base = git(other, "rev-parse", "HEAD~1");
    let last = tip;
    for (let i = 0; i < 56; i++) {
      last = git(here, "commit-tree", tree, "-p", base, "-m", `rebase ${i}`);
      git(here, "update-ref", "refs/remotes/origin/ashot/feature", last);
    }
    git(here, "push", "-q", "--force", "origin", `${last}:refs/heads/ashot/feature`);
    return { here, tip, last };
  }

  test("is superseded for a run started here after 56 more pushes", async () => {
    const { here, last } = pushedOften();
    expect(await branchHead(here, "ashot/feature")).toEqual({ head: last, remote_tip: last });
  }, 60_000);

  test("is superseded for a run placed here after 56 more pushes", async () => {
    const { here, last } = pushedOften();
    expect(await fetchBranch(here, "ashot/feature")).toBe(last);
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(last);
  }, 60_000);

  test("a commit this checkout lacks is not held", async () => {
    const { here, tip } = world();
    await branchHead(here, "ashot/feature");
    expect(await originHeld(here, "ashot/feature", tip, [])).toBe(true);
    expect(await originHeld(here, "ashot/feature", "1".repeat(40), [tip])).toBe(false);
  });
});

// ct-117427: the run of PR #655 tested and reviewed main's own commit, because another session's fetch replaced
// FETCH_HEAD between this fetch and its read.
describe("fetchBranch beside another session's fetch", () => {
  /** Runs `fn` with a git on PATH that lets another fetch, of main, finish right after each fetch, before its caller goes on. */
  async function withFetchLandingAfter<T>(here: string, fn: () => Promise<T>): Promise<T> {
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    const bin = `${here}-bin`;
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n"${real}" "$@"; code=$?\ncase " $* " in *" fetch "*) "${real}" -C "${here}" fetch -q origin main; echo x >> "${bin}/other" ;; esac\nexit $code\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      return await fn();
    } finally {
      process.env.PATH = PATH;
      expect(fs.existsSync(path.join(bin, "other"))).toBe(true);
    }
  }
  const privateRefs = (here: string) => git(here, "for-each-ref", "refs/cast");

  test("takes the branch's tip when a fetch of main lands before it reads", async () => {
    const { here, tip } = world();
    const main = git(here, "rev-parse", "origin/main");
    expect(await withFetchLandingAfter(here, () => fetchBranch(here, "ashot/feature"))).toBe(tip);
    expect(git(here, "rev-parse", "FETCH_HEAD")).toBe(main);
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(tip);
    expect(git(here, "rev-parse", "refs/remotes/origin/ashot/feature")).toBe(tip);
    expect(privateRefs(here)).toBe("");
  });

  test("a branch origin does not have fails, moving nothing and leaving no ref of its own", async () => {
    const { here } = world();
    const before = git(here, "for-each-ref");
    await expect(fetchBranch(here, "nobody/branch")).rejects.toThrow(/couldn't find remote ref/);
    expect(git(here, "for-each-ref")).toBe(before);
  });

  // git moves refs/remotes/origin/<branch> itself during the fetch, before local commits are weighed against it.
  test("commits only here still refuse the move, and a tip origin held before its rewrite does not", async () => {
    const { other, here, tip } = world();
    await fetchBranch(here, "ashot/feature");
    git(other, "commit", "-q", "--amend", "-m", "the change, rebased");
    git(other, "push", "-q", "--force", "origin", "ashot/feature");
    const rebased = git(other, "rev-parse", "HEAD");
    const only = git(here, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "never pushed");
    git(here, "update-ref", "refs/heads/ashot/feature", only);
    await expect(fetchBranch(here, "ashot/feature")).rejects.toThrow(UnpushedCommitsError);
    expect(git(here, "rev-parse", "refs/heads/ashot/feature")).toBe(only);
    expect(git(here, "rev-parse", "refs/remotes/origin/ashot/feature")).toBe(rebased);
    expect(privateRefs(here)).toBe("");
    git(here, "update-ref", "refs/heads/ashot/feature", tip);
    expect(await fetchBranch(here, "ashot/feature")).toBe(rebased);
  });

  test("a superseded tip is not unpushed where the checkout keeps no reflog", async () => {
    const { other, here } = world();
    git(here, "config", "core.logAllRefUpdates", "false");
    fs.rmSync(path.join(here, ".git", "logs"), { recursive: true, force: true });
    await fetchBranch(here, "ashot/feature");
    git(other, "commit", "-q", "--amend", "-m", "the change, rebased");
    git(other, "push", "-q", "--force", "origin", "ashot/feature");
    expect(await fetchBranch(here, "ashot/feature")).toBe(git(other, "rev-parse", "HEAD"));
  });
});

describe("a branch with nothing main lacks", () => {
  test("is said, once main holds its tip, by main as origin has it now", async () => {
    const { other, here, tip } = world();
    await fetchBranch(here, "ashot/feature");
    expect(await nothingBeyondMain(here, "ashot/feature", tip)).toBeNull();
    const base = git(here, "rev-parse", "origin/main");
    expect(await nothingBeyondMain(here, "ashot/feature", base)).toContain("ashot/feature has no commits that main lacks");
    // Landed since this checkout last fetched main, which stays where it was.
    git(other, "push", "-q", "origin", "HEAD:main");
    expect(await nothingBeyondMain(here, "ashot/feature", tip)).toContain("If the change has landed, it is done");
    expect(git(here, "rev-parse", "origin/main")).toBe(base);
  });

  test("cannot be told without a default branch of origin's", async () => {
    const { here, tip } = world();
    git(here, "remote", "remove", "origin");
    expect(await nothingBeyondMain(here, "ashot/feature", git(here, "rev-parse", "HEAD"))).toBeNull();
    expect(await nothingBeyondMain(here, "ashot/feature", tip)).toBeNull();
  });

  test("matters to a flow that lands it, not to one that judges, checks or deploys it", () => {
    const lands = (slug: string) => { const f = resolveWorkflowSource(slug, sandbox)!; return landsBranch(parseWorkflowSource(f.source, f.dir)); };
    for (const slug of ["change", "personal", "ship"]) expect([slug, lands(slug)]).toEqual([slug, true]);
    for (const slug of ["deploy", "review", "check", "judge", "eval", "line"]) expect([slug, lands(slug)]).toEqual([slug, false]);
    expect(landsBranch(parseWorkflowSource(`digraph c { graph [extends="change"] }`, sandbox))).toBe(true);
  });
});
