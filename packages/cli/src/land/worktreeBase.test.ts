import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mergeBack } from "../mergeBack.js";
import { pruneTree, treePatch } from "./prune.js";
import { scanRepo, withWorkingIndex, type TreeReport } from "./scan.js";

// Each case runs a few dozen git processes; a loaded machine takes seconds for them.
setDefaultTimeout(60_000);

let dir: string;
let root: string;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (cwd: string, file: string, text: string | Buffer) => fs.writeFileSync(path.join(cwd, file), text);
const commit = (cwd: string, file: string, text: string | Buffer) => { write(cwd, file, text); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", `change ${file}`); return git(cwd, "rev-parse", "HEAD"); };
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

test("a tree whose branch moved onto a newer main while its files stayed old is measured from the files' own main", async () => {
  const mixed = cut("mixed");
  const elsewhere = cut("elsewhere");
  commit(elsewhere, "own.ts", "own\n");
  // It took one main properly, then a second moved only its branch.
  mainMoves();
  git(elsewhere, "rebase", "-q", "origin/main");
  commit(root, "a.ts", "a2\n");
  mainMoves(5);
  git(mixed, "reset", "-q", "origin/main");
  const other = cut("other", "elsewhere");
  git(other, "rebase", "-q", "origin/main");
  git(root, "update-ref", "refs/heads/elsewhere", git(other, "rev-parse", "HEAD"));
  write(mixed, "wip.ts", "w\n");
  expect(names(await scanned(mixed))).toEqual(["wip.ts"]);
  expect(names(await scanned(elsewhere))).toEqual(["own.ts"]);
});

test("work a tree was cut from is never its own, whether it then merges or rebases onto a newer main", async () => {
  const parent = cut("parent");
  commit(parent, "feature.ts", "f1\nf2\nf3\nf4\n");
  const merged = cut("merged", "parent");
  const rebased = cut("rebased", "parent");
  for (const w of [merged, rebased]) commit(w, "own.ts", `${path.basename(w)}\n`);
  mainMoves();
  git(merged, "merge", "-q", "--no-edit", "origin/main");
  git(rebased, "rebase", "-q", "origin/main");
  write(parent, "feature.ts", "f1\nf2\nf3\nf4\nparent's next line\n");
  expect([names(await scanned(merged)), names(await scanned(rebased))]).toEqual([["own.ts"], ["own.ts"]]);
  expect(await mergeBack(rebased, parent)).toEqual({ state: "merged", files: ["own.ts"] });
  expect(fs.readFileSync(path.join(parent, "feature.ts"), "utf-8")).toContain("parent's next line");
});

test("when main reworked the file a tree was cut with, that file is measured from main's version", async () => {
  const feature = cut("feature");
  commit(feature, "feature.ts", "ours\n");
  const child = cut("child", "feature");
  commit(child, "own.ts", "own\n");
  commit(root, "feature.ts", "main's own\n");
  mainMoves();
  try { git(child, "merge", "-q", "--no-edit", "origin/main"); } catch { /* the conflict is resolved next */ }
  commit(child, "feature.ts", "both\n");
  const t = await scanned(child);
  expect(names(t)).toEqual(["feature.ts", "own.ts"]);
  expect(String(await treePatch(t))).not.toContain("<<<<<<<");
});

test("a commit the tree landed by id stays its work without main's commits since, also when main reworked the same lines", async () => {
  const tree = cut("landed-then-moved");
  commit(tree, "one.ts", "1\n");
  git(tree, "push", "-q", "origin", "HEAD:main");
  git(root, "pull", "-q", "--ff-only", "origin", "main");
  mainMoves(4);
  git(tree, "rebase", "-q", "origin/main");
  commit(tree, "two.ts", "2\n");
  expect(names(await scanned(tree))).toEqual(["one.ts", "two.ts"]);
  commit(root, "one.ts", "main's 1\n");
  mainMoves(1);
  git(tree, "rebase", "-q", "origin/main");
  expect(names(await scanned(tree))).toEqual(["one.ts", "two.ts"]);
});

test("prune keeps the base its patch applies to, though no branch holds it", async () => {
  const parent = cut("parent");
  commit(parent, "feature.ts", "f\n");
  const tree = cut("pruned", "parent");
  commit(tree, "own.ts", "own\n");
  mainMoves();
  git(tree, "rebase", "-q", "origin/main");
  const t = await scanned(tree);
  const home = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(dir, "home");
  try {
    const r = await pruneTree(t, root);
    git(root, "reflog", "expire", "--expire=now", "--all");
    git(root, "gc", "-q", "--prune=now");
    const back = cut("back", t.base);
    git(back, "apply", "--index", r.archived!);
    expect(git(back, "write-tree")).toBe(git(root, "rev-parse", `${t.head}^{tree}`));
  } finally {
    if (home === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = home;
  }
});

test("prune keeps the commits of a tree on no branch, though none of them are its own work", async () => {
  const parent = cut("parent");
  const work = commit(parent, "feature.ts", "f\n");
  const tree = path.join(dir, "detached");
  git(root, "worktree", "add", "-q", "--detach", tree, work);
  const t = await scanned(tree);
  expect(names(t)).toEqual([]);
  const r = await pruneTree(t, root);
  expect(git(root, "rev-parse", r.branchRef!)).toBe(work);
});

test("work a tree was cut from is not its own once the tree rebased and landed it by id", async () => {
  const parent = cut("parent");
  commit(parent, "feature.ts", "f1\nf2\nf3\nf4\n");
  const worker = cut("worker", "parent");
  mainMoves();
  commit(worker, "own.ts", "own\n");
  git(worker, "rebase", "-q", "origin/main");
  git(worker, "push", "-q", "origin", "HEAD:main");
  write(parent, "feature.ts", "f1\nf2\nf3\nf4\nparent's next line\n");
  expect(names(await scanned(worker))).toEqual(["own.ts"]);
  expect(await mergeBack(worker, parent)).toEqual({ state: "merged", files: ["own.ts"] });
});

test("a fix the tree folded into a commit it was cut with stays its work after landing by id", async () => {
  const parent = cut("parent");
  write(parent, "kept file.ts", "k\n");
  commit(parent, "feature.ts", "f1\n");
  const worker = cut("worker", "parent");
  mainMoves();
  write(worker, "feature.ts", "f1\nthe worker's fix\n");
  git(worker, "commit", "-qa", "--amend", "--no-edit");
  git(worker, "rebase", "-q", "origin/main");
  git(worker, "push", "-q", "origin", "HEAD:main");
  expect(names(await scanned(worker))).toEqual(["feature.ts"]);
});

test("a tree reset to an older main than its cut is measured from that older main", async () => {
  mainMoves(3);
  const tree = cut("older");
  git(tree, "reset", "-q", "--hard", "HEAD~2");
  commit(tree, "own.ts", "own\n");
  expect(names(await scanned(tree))).toEqual(["own.ts"]);
  // Only its branch moved back: the files still stand on the cut.
  const mixed = cut("older-mixed");
  git(mixed, "reset", "-q", "HEAD~2");
  expect(names(await scanned(mixed))).toEqual([]);
});

test("a tree whose first reflog entry has no message is measured from whole commit ids", async () => {
  const at = git(root, "rev-parse", "HEAD");
  const tree = path.join(dir, "detached");
  git(root, "worktree", "add", "-q", "--detach", tree);
  expect((await scanned(tree)).base).toBe(at);
  mainMoves();
  git(tree, "reset", "-q", "--hard", "origin/main");
  expect((await scanned(tree)).base).toBe(git(root, "rev-parse", "origin/main"));
});

test("an edit in another encoding is not judged landed because main made one that decodes alike", async () => {
  const latin = (text: string) => Buffer.from(text, "latin1");
  commit(root, "menu.txt", "one\ntwo\n");
  mainMoves(1);
  const tree = cut("latin");
  write(tree, "menu.txt", latin("one\ntwo\nth\xe9\n"));
  commit(root, "menu.txt", latin("ONE\ntwo\nth\xe8\n"));
  mainMoves(1);
  const t = await scanned(tree);
  expect(t.counts).toMatchObject({ absorbed: 0, both: 1 });
  expect(t.verdict).toBe("review");
});

test("a commit in another encoding the tree revised while rebasing stays its work", async () => {
  const latin = (text: string) => Buffer.from(text, "latin1");
  const parent = cut("parent");
  commit(parent, "menu.txt", latin("th\xe9\n"));
  const tree = cut("worker", "parent");
  mainMoves();
  git(tree, "reset", "-q", "--hard", "origin/main");
  commit(tree, "menu.txt", latin("th\xe8\n"));
  git(tree, "push", "-q", "origin", "HEAD:main");
  git(root, "fetch", "-q");
  expect(names(await scanned(tree))).toEqual(["menu.txt"]);
});
