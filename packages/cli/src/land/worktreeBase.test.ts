import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mergeBack } from "../mergeBack.js";
import { treePatch } from "./prune.js";
import { scanRepo, withWorkingIndex, type TreeReport } from "./scan.js";

// Each case runs a few dozen git processes; a loaded machine takes seconds for them.
setDefaultTimeout(60_000);

let dir: string;
let root: string;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (cwd: string, file: string, text: string) => fs.writeFileSync(path.join(cwd, file), text);
const commit = (cwd: string, file: string, text: string) => { write(cwd, file, text); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", `change ${file}`); return git(cwd, "rev-parse", "HEAD"); };
const cut = (name: string, from = "HEAD") => { const p = path.join(dir, name); git(root, "worktree", "add", "-q", "-b", name, p, from); return p; };
/** Main takes `n` commits of its own and pushes them. */
const mainMoves = (n = 3) => { for (let i = 0; i < n; i++) commit(root, `main${i}.ts`, `main ${i} ${Math.random()}\n`); git(root, "push", "-q", "origin", "HEAD:main"); };
/** The tree as a scan a day from now reports it, so that nothing reads as just edited. */
const scanned = async (tree: string): Promise<TreeReport> =>
  (await scanRepo(root, { roster: [], processCwds: [], fetch: false, now: Date.now() + 86_400_000 })).trees.find((t) => t.path === tree)!;
const names = (t: TreeReport) => t.files.map((f) => f.path).sort();

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-base-")));
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", path.join(dir, "origin.git"), "repo");
  root = path.join(dir, "repo");
  git(root, "checkout", "-q", "-B", "main");
  commit(root, "a.ts", "a1\n");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "remote", "set-head", "origin", "main");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a tree rebased onto a newer main holds its own committed and uncommitted work, and none of main's", async () => {
  const tree = cut("moved");
  commit(tree, "own.ts", "own\n");
  mainMoves();
  git(tree, "rebase", "-q", "origin/main");
  write(tree, "a.ts", "a edited\n");
  write(tree, "untracked.ts", "u\n");
  const t = await scanned(tree);
  expect(names(t)).toEqual(["a.ts", "own.ts", "untracked.ts"]);
  expect(t.verdict).toBe("ready");
  // The patch on the recorded base gives the tree back exactly.
  const patch = path.join(dir, "p.patch");
  fs.writeFileSync(patch, await treePatch(t));
  const back = cut("back", t.base);
  git(back, "apply", "--index", patch);
  expect(git(back, "write-tree")).toBe(await withWorkingIndex(tree, async (e) => execFileSync("git", ["-C", tree, "write-tree"], { encoding: "utf-8", env: { ...env, ...e } }).trim()));
});

test("a tree that merged a newer main, or was reset onto it, is measured from that main", async () => {
  const merged = cut("merged");
  commit(merged, "m.ts", "m\n");
  const reset = cut("reset");
  mainMoves();
  git(merged, "merge", "-q", "--no-edit", "origin/main");
  git(reset, "reset", "-q", "--hard", "origin/main");
  commit(reset, "r.ts", "r\n");
  expect(names(await scanned(merged))).toEqual(["m.ts"]);
  expect(names(await scanned(reset))).toEqual(["r.ts"]);
});

test("a tree whose branch never took a newer main keeps the commit it was cut at, on main or on another branch", async () => {
  const onMain = git(root, "rev-parse", "HEAD");
  const plain = cut("plain");
  commit(plain, "p.ts", "p\n");
  const feature = commit(cut("feature"), "feature.ts", "f\n");
  const child = cut("child", "feature");
  commit(child, "c.ts", "c\n");
  mainMoves();
  expect([(await scanned(plain)).base, (await scanned(child)).base]).toEqual([onMain, feature]);
  expect(names(await scanned(child))).toEqual(["c.ts"]);
});

test("a commit that puts a file back as it was at the cut is work, not an unchanged file", async () => {
  const tree = cut("back-to-a1");
  commit(root, "a.ts", "a2\n");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(tree, "rebase", "-q", "origin/main");
  commit(tree, "a.ts", "a1\n");
  const t = await scanned(tree);
  expect(names(t)).toEqual(["a.ts"]);
  expect(t.verdict).toBe("ready");
});

test("work main took by its own commits and then reverted is not judged landed", async () => {
  const tree = cut("reverted");
  mainMoves();
  git(tree, "rebase", "-q", "origin/main");
  commit(tree, "one.ts", "1\n");
  commit(tree, "two.ts", "2\n");
  git(root, "merge", "-q", "--ff-only", "reverted");
  git(root, "revert", "--no-edit", "HEAD~1..HEAD");
  mainMoves(1);
  const t = await scanned(tree);
  expect(names(t)).toEqual(["one.ts", "two.ts"]);
  expect(t.verdict).toBe("ready");
});

test("without a remote, a tree's committed work is still its own", async () => {
  git(root, "remote", "remove", "origin");
  const tree = cut("local");
  commit(tree, "own.ts", "own\n");
  expect(names(await scanned(tree))).toEqual(["own.ts"]);
  commit(root, "main.ts", "m\n");
  git(tree, "rebase", "-q", "main");
  expect(names(await scanned(tree))).toEqual(["own.ts"]);
});

test("a merge back brings the parent a rebased worker's commits and edits, and none of main's", async () => {
  const worker = cut("worker");
  const parent = cut("parent");
  commit(worker, "own.ts", "own\n");
  mainMoves();
  git(worker, "rebase", "-q", "origin/main");
  write(worker, "wip.ts", "w\n");
  expect(await mergeBack(worker, parent)).toEqual({ state: "merged", files: ["own.ts", "wip.ts"] });
  expect(fs.readdirSync(parent).filter((f) => f !== ".git").sort()).toEqual(["a.ts", "own.ts", "wip.ts"]);
});

test("a merge back brings commits the worker already landed on main to a parent that lacks them", async () => {
  const worker = cut("landed-worker");
  const parent = cut("parent");
  commit(worker, "own.ts", "own\n");
  git(worker, "push", "-q", "origin", "HEAD:main");
  expect(await mergeBack(worker, parent)).toEqual({ state: "merged", files: ["own.ts"] });
});
