import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keptTree } from "../deployAtCommit.js";
import { sweepHostDisk } from "../hostDiskSweep.js";
import { pruneTree } from "../land/prune.js";
import type { TreeReport } from "../land/scan.js";
import { releaseSessionWorktree } from "../worktreeGc.js";
import { acquireWorkspace, releaseWorkspace } from "./lifecycle.js";
import { ownReservationIs } from "../test-helpers/ownReservation.js";

setDefaultTimeout(60_000);

let root: string;
let repo: string;
let savedDir: string | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();

beforeEach(() => {
  savedDir = process.env.CODECAST_DIR;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nested-trees-")));
  process.env.CODECAST_DIR = path.join(root, "home");
  ownReservationIs(null);
  repo = path.join(root, "work", "repo");
  fs.mkdirSync(repo, { recursive: true });
  const origin = path.join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "main\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
});
afterEach(() => {
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A worktree of `from`, with a workspace record or without. */
async function make(from: string, name: string, recorded: boolean): Promise<string> {
  if (recorded) return (await acquireWorkspace(from, name, { skipSetup: true, skipHooks: true, skipPool: true })).workspace.path;
  const at = path.join(from, ".codecast", "worktrees", name);
  git(from, "worktree", "add", "-qb", `codecast/${name}`, at, "origin/main");
  return at;
}
const pair = async (recorded: boolean) => {
  const outer = await make(repo, "outer", recorded);
  return { outer, inner: await make(outer, "inner", recorded) };
};
const report = (at: string): TreeReport => ({ path: at, repo: "repo", primary: false, files: [], branch: git(at, "symbolic-ref", "--short", "HEAD"), head: git(at, "rev-parse", "HEAD") }) as unknown as TreeReport;

/** The ways the outer tree goes with nobody naming it, each giving the reason it was kept, or null when it went. */
const removals: Record<string, (outer: string) => Promise<string | null>> = {
  "a session's end": async (outer) => { const v = await releaseSessionWorktree(outer); return v.action === "kept" ? v.reason : null; },
  "the host sweep": async () => (await sweepHostDisk({ workDir: path.join(root, "work"), inUsePaths: [], log: () => {}, processCwds: async () => [], processArgs: async () => [] })).kept[0]?.reason ?? null,
  "prune": async (outer) => (await pruneTree(report(outer), repo)).error ?? null,
};

const work: Record<string, (inner: string) => void> = {
  "an uncommitted edit": (inner) => fs.writeFileSync(path.join(inner, "a.txt"), "edited\n"),
  "an untracked file": (inner) => fs.writeFileSync(path.join(inner, "new.txt"), "new\n"),
  "a commit no branch holds": (inner) => { git(inner, "checkout", "-q", "--detach"); fs.writeFileSync(path.join(inner, "new.txt"), "new\n"); git(inner, "add", "-A"); git(inner, "commit", "-qm", "loose"); },
  "a .git nothing answers for": (inner) => fs.writeFileSync(path.join(inner, ".git"), "gitdir: /nowhere\n"),
};

describe.each([["recorded", true], ["unrecorded", false]] as const)("%s worktrees, one inside another", (_label, recorded) => {
  for (const [how, remove] of Object.entries(removals)) {
    test.each(Object.keys(work))(`${how} keeps the outer one, naming the inner one, over %s`, async (what) => {
      const { outer, inner } = await pair(recorded);
      work[what](inner);
      const files = fs.readdirSync(inner).sort();
      expect(await remove(outer)).toContain(".codecast/worktrees/inner inside it stays");
      expect(fs.readdirSync(inner).sort()).toEqual(files);
      expect(fs.existsSync(path.join(outer, "a.txt"))).toBe(true);
    });

    test(`${how} takes the outer one when the inner one has nothing to lose`, async () => {
      const { outer } = await pair(recorded);
      expect(await remove(outer)).toBeNull();
      expect(fs.existsSync(outer)).toBe(false);
    });
  }

  for (const [how, remove] of [["prune", (inner: string) => pruneTree(report(inner), repo)], ["a session's end", (inner: string) => releaseSessionWorktree(path.join(inner, "."))]] as const) {
    test(`${how} of the inner one leaves everything in the outer one`, async () => {
      const { outer, inner } = await pair(recorded);
      fs.writeFileSync(path.join(outer, "a.txt"), "edited\n");
      fs.writeFileSync(path.join(outer, "new.txt"), "untracked\n");
      await remove(inner);
      expect(fs.existsSync(inner)).toBe(false);
      expect(fs.readFileSync(path.join(outer, "a.txt"), "utf-8")).toBe("edited\n");
      expect(fs.readFileSync(path.join(outer, "new.txt"), "utf-8")).toBe("untracked\n");
      expect(git(outer, "status", "--porcelain").split("\n").map((l) => l.trim()).sort()).toEqual(["?? new.txt", "M a.txt"]);
    });
  }
});

test("a workspace release, as flow runs and scratch trees use, keeps a worktree with work inside it", async () => {
  const { inner } = await pair(true);
  work["an untracked file"](inner);
  await expect(releaseWorkspace(repo, "outer")).rejects.toThrow(".codecast/worktrees/inner inside it stays: uncommitted changes");
  expect(fs.existsSync(path.join(inner, "new.txt"))).toBe(true);
});

describe("a worktree whose own .git is broken", () => {
  const breakIt = (tree: string) => fs.rmSync(path.join(repo, ".git", "worktrees", path.basename(tree)), { recursive: true });

  test("is released when nothing is inside it, so it can be made again", async () => {
    const outer = await make(repo, "outer", true);
    breakIt(outer);
    await releaseWorkspace(repo, "outer");
    expect(fs.existsSync(outer)).toBe(false);
  });

  test("is kept when a worktree inside it holds work", async () => {
    const { outer, inner } = await pair(true);
    work["an untracked file"](inner);
    breakIt(outer);
    await expect(releaseWorkspace(repo, "outer")).rejects.toThrow("worktrees/inner inside it stays: uncommitted changes");
    expect(fs.existsSync(path.join(inner, "new.txt"))).toBe(true);
  });

  test("does not block its deploy target: the kept tree is replaced", async () => {
    const sha = git(repo, "rev-parse", "HEAD");
    const first = await keptTree("web")(repo, sha);
    await first.release();
    breakIt(first.path);
    const again = await keptTree("web")(repo, sha);
    expect(git(again.path, "rev-parse", "HEAD")).toBe(sha);
    await again.release();
  });
});

test.each([true, false])("an inner worktree a dead process left locked goes with the outer one, and git lets its branch go (recorded: %s)", async (recorded) => {
  const outer = await make(repo, "outer", recorded);
  const agent = path.join(outer, ".claude", "worktrees", "agent-a");
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".claude/\n");
  git(outer, "worktree", "add", "-qb", "agent-a", agent, "origin/main");
  git(outer, "worktree", "lock", "--reason", "claude agent (pid 99999999)", agent);
  expect(await removals["a session's end"](outer)).toBeNull();
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("agent-a");
  git(repo, "worktree", "add", "-q", path.join(root, "again"), "agent-a");
});

test("a worktree two levels down keeps the outermost one", async () => {
  const { outer, inner } = await pair(false);
  const deepest = await make(inner, "deepest", false);
  work["an untracked file"](deepest);
  expect(await removals["a session's end"](outer)).toContain("worktrees/deepest inside it stays");
  expect(fs.existsSync(path.join(deepest, "new.txt"))).toBe(true);
});

test("a repository of its own inside keeps the outer one: its other branches are nowhere else", async () => {
  const outer = await make(repo, "outer", false);
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), path.join(outer, ".conductor", "clone")]);
  expect(await removals["prune"](outer)).toContain(".conductor/clone inside it stays: it is a repository of its own");
});
