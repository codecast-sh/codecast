// What `cast land prune` keeps of a tree must outlive the next prune: two trees can carry one archive name.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { branchForRemovedTree } from "../workflow/runWorktree.js";
import { ARCHIVE_BASE_REF_PREFIX, ARCHIVE_REF_PREFIX, archiveDir, archiveName, pruneTree, treePatch } from "./prune.js";
import { treeChanges, type TreeReport } from "./scan.js";

setDefaultTimeout(60_000);

let home: string;
let state: IsolatedCodecastDir;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const refs = (repo: string) => git(repo, "for-each-ref", "--format=%(refname)", "refs/codecast/").split("\n").filter(Boolean);
const saved = () => fs.readdirSync(archiveDir()).sort();

function makeRepo(...at: string[]): string {
  const repo = path.join(home, ...at);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  return repo;
}
/** A worktree at `at` with one commit of its own and, when `file` is given, that file unsaved. */
function makeTree(repo: string, at: string, branch: string | null, text: string, file: string | null = "work.txt"): TreeReport {
  git(repo, "worktree", "add", "-q", ...(branch ? ["-b", branch] : ["--detach"]), at);
  const base = git(at, "rev-parse", "HEAD");
  git(at, "commit", "-q", "--allow-empty", "-m", text);
  if (file) fs.writeFileSync(path.join(at, file), `${text}\n`);
  return {
    path: at, repo: path.basename(repo), primary: false, branch, head: git(at, "rev-parse", "HEAD"), base, lastActivity: Date.now(),
    verdict: "stale", reason: "test", files: file ? [{ path: file, verdict: "only" }] : [], counts: { same: 0, absorbed: 0, only: 1, both: 0 }, owner: null,
  } as unknown as TreeReport;
}
/** The archive one prune left is whole and that tree's own: patch, note and both refs, under one name. */
function expectWhole(repo: string, t: TreeReport, archived: string | null, text: string) {
  const name = path.basename(archived!, ".patch");
  expect(fs.readFileSync(archived!, "utf-8")).toContain(`+${text}\n`);
  expect(JSON.parse(fs.readFileSync(path.join(archiveDir(), `${name}.json`), "utf-8"))).toMatchObject({ path: t.path, head: t.head, base: t.base });
  expect(git(repo, "rev-parse", `${ARCHIVE_REF_PREFIX}${name}`)).toBe(t.head!);
  expect(git(repo, "rev-parse", `${ARCHIVE_BASE_REF_PREFIX}${name}`)).toBe(t.base);
}

beforeEach(() => {
  state = isolateCodecastDir();
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prune-names-")));
});
afterEach(() => {
  // A released tree's trash is still being deleted in the background.
  for (let n = 0; n < 20 && fs.existsSync(home); n++) fs.rmSync(home, { recursive: true, force: true });
  state.restore();
});

test("two repositories with the same folder name each keep their tree's archive", async () => {
  const [one, two] = [makeRepo("x", "app"), makeRepo("y", "app")];
  const a = makeTree(one, path.join(home, "x", "wt", "fix"), "fix", "from x");
  const b = makeTree(two, path.join(home, "y", "wt", "fix"), "fix", "from y");
  const [ra, rb] = [await pruneTree(a, one), await pruneTree(b, two)];
  expectWhole(one, a, ra.archived, "from x");
  expectWhole(two, b, rb.archived, "from y");
  expect(path.basename(rb.archived!)).toBe(`${archiveName(b)}-2.patch`);
});

test("trees with the same folder name, pruned at the same moment, each keep theirs", async () => {
  const repo = makeRepo("app");
  const trees = ["one", "two", "three"].map((n) => makeTree(repo, path.join(home, n, "agent"), `b-${n}`, `from ${n}`));
  // Two on no branch and without a file: their commits are all there is to keep.
  const bare = ["four", "five"].map((n) => makeTree(repo, path.join(home, n, "agent"), null, `from ${n}`, null));
  const done = await Promise.all([...trees, ...bare].map((t) => pruneTree(t, repo)));
  trees.forEach((t, i) => expectWhole(repo, t, done[i].archived, `from ${["one", "two", "three"][i]}`));
  bare.forEach((t, i) => expect(git(repo, "rev-parse", done[3 + i].branchRef!)).toBe(t.head!));
  expect(new Set(done.map((r) => r.archived ?? r.branchRef)).size).toBe(5);
  expect(saved()).toHaveLength(6);
});

// Git reads the list one entry at a time and fails all of it when another prune takes an entry away meanwhile.
for (const [fails, times] of [[2, "twice"], [99, "every time"]] as const) {
  test(`a tree is ${fails === 2 ? "pruned" : "kept"} when git's list of worktrees fails ${times}`, async () => {
    const repo = makeRepo("app");
    const tree = makeTree(repo, path.join(home, "wt", "agent"), "fix", "mine");
    const bin = path.join(home, "bin"), asked = path.join(home, "asked");
    const real = Bun.which("git")!, savedPath = process.env.PATH;
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case "$*" in "-C ${repo} worktree list --porcelain")
  echo asked >> "${asked}"
  if [ "$(wc -l < "${asked}")" -le ${fails} ]; then echo "fatal: Invalid path '${repo}/.git/worktrees/gone': No such file or directory" >&2; exit 128; fi;;
esac
exec "${real}" "$@"
`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const done = await pruneTree(tree, repo);
      expect(fs.existsSync(tree.path)).toBe(fails !== 2);
      if (fails === 2) expectWhole(repo, tree, done.archived, "mine");
      else expect(done.error).toStartWith("could not list the worktrees inside it: ");
    } finally {
      process.env.PATH = savedPath;
    }
  });
}

test("one worktree name used and pruned twice in a day keeps both, and the branch comes back as it last was", async () => {
  const repo = makeRepo("app");
  const at = path.join(home, "wt", "fix");
  const first = makeTree(repo, at, "fix", "first");
  const r1 = await pruneTree(first, repo);
  const second = makeTree(repo, at, "fix", "second");
  const r2 = await pruneTree(second, repo);
  expectWhole(repo, first, r1.archived, "first");
  expectWhole(repo, second, r2.archived, "second");
  expect(await branchForRemovedTree(repo, "fix")).toBe("free");
  expect(git(repo, "rev-parse", "fix")).toBe(second.head!);
});

test("a branch head an earlier version archived under the branch's name alone is kept when that name moves on", async () => {
  const repo = makeRepo("app");
  const old = makeTree(repo, path.join(home, "wt", "old"), "fix", "old");
  git(repo, "update-ref", `${ARCHIVE_REF_PREFIX}fix`, old.head!);
  git(repo, "worktree", "remove", "--force", old.path);
  git(repo, "branch", "-D", "fix");
  const now = makeTree(repo, path.join(home, "wt", "new"), "fix", "new");
  await pruneTree(now, repo);
  expect(git(repo, "rev-parse", `${ARCHIVE_REF_PREFIX}fix`)).toBe(now.head!);
  expect(git(repo, "rev-parse", `${ARCHIVE_REF_PREFIX}${archiveName(now)}-before`)).toBe(old.head!);
});

test("a prune that cannot archive leaves the tree, and none of the name it took", async () => {
  const repo = makeRepo("app");
  const t = makeTree(repo, path.join(home, "wt", "fix"), "fix/deep", "kept");
  // git cannot hold a ref under another ref's name.
  git(repo, "update-ref", `${ARCHIVE_REF_PREFIX}fix`, t.base);
  await expect(pruneTree(t, repo)).rejects.toThrow();
  expect(fs.readFileSync(path.join(t.path, "work.txt"), "utf-8")).toBe("kept\n");
  expect(refs(repo)).toEqual([`${ARCHIVE_REF_PREFIX}fix`]);
  expect(saved()).toEqual([]);
});

test("a repository or tree folder git would not take as a ref name is pruned and archived all the same", async () => {
  const repo = makeRepo("My App");
  for (const [i, leaf] of ["a..b", "bun.lock", "dot.", "plain"].entries()) {
    const bare = makeTree(repo, path.join(home, `bare${i}`, leaf), `bare-${i}`, `bare ${i}`, null);
    const full = makeTree(repo, path.join(home, `full${i}`, leaf), `full-${i}`, `full ${i}`);
    expect(git(repo, "rev-parse", (await pruneTree(bare, repo)).branchRef!)).toBe(bare.head!);
    expectWhole(repo, full, (await pruneTree(full, repo)).archived, `full ${i}`);
    expect([fs.existsSync(bare.path), fs.existsSync(full.path)]).toEqual([false, false]);
  }
});

test("a release refused with the tree whole leaves no archive behind, however often it is tried", async () => {
  const repo = makeRepo("app");
  const t = makeTree(repo, path.join(home, "wt", "fix"), "fix", "kept");
  git(repo, "worktree", "lock", t.path);
  for (let n = 0; n < 3; n++) await expect(pruneTree(t, repo)).rejects.toThrow("locked");
  expect(saved()).toEqual([]);
  expect(refs(repo)).toEqual([]);
  git(repo, "worktree", "unlock", t.path);
  expectWhole(repo, t, (await pruneTree(t, repo)).archived, "kept");
});

for (const earlier of [false, true]) test(`a tree that moves on between refused releases can still be pruned${earlier ? ", an earlier version's archive of its branch kept throughout" : ""}`, async () => {
  const repo = makeRepo("app");
  const t = makeTree(repo, path.join(home, "wt", "fix"), "fix", "kept");
  const old = git(repo, "commit-tree", "-m", "old", `${t.base}^{tree}`);
  if (earlier) git(repo, "update-ref", `${ARCHIVE_REF_PREFIX}fix`, old);
  const start = git(repo, "for-each-ref", "refs/codecast/");
  git(repo, "worktree", "lock", t.path);
  for (let n = 0; n < 3; n++) {
    git(t.path, "commit", "-q", "--allow-empty", "-m", `more ${n}`);
    t.head = git(t.path, "rev-parse", "HEAD");
    await expect(pruneTree(t, repo)).rejects.toThrow("locked");
    expect(git(repo, "for-each-ref", "refs/codecast/")).toBe(start);
  }
  git(repo, "worktree", "unlock", t.path);
  expectWhole(repo, t, (await pruneTree(t, repo)).archived, "kept");
  expect(git(repo, "rev-parse", `${ARCHIVE_REF_PREFIX}fix`)).toBe(t.head!);
  if (earlier) expect(git(repo, "rev-parse", `${ARCHIVE_REF_PREFIX}${archiveName(t)}-before`)).toBe(old);
});

test("a release that fails with part of the tree gone keeps the archive", async () => {
  const repo = makeRepo("app");
  const t = makeTree(repo, path.join(home, "wt", "fix"), "fix", "kept");
  git(repo, "worktree", "lock", t.path);
  // The branch's ref is written after the patch and before the release: the file goes in between.
  fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "hooks", "reference-transaction"), `#!/bin/sh\nif grep -q " ${ARCHIVE_REF_PREFIX}fix$"; then rm -f "${path.join(t.path, "work.txt")}"; fi\n`, { mode: 0o755 });
  await expect(pruneTree(t, repo)).rejects.toThrow("locked");
  expect(fs.existsSync(path.join(t.path, "work.txt"))).toBe(false);
  expectWhole(repo, t, path.join(archiveDir(), `${archiveName(t)}.patch`), "kept");
});

test("files that are not UTF-8 come back from the archive byte for byte, whatever the person's diff settings", async () => {
  const repo = makeRepo("app");
  const latin = (text: string) => Buffer.from(text, "latin1");
  fs.writeFileSync(path.join(repo, "old.txt"), latin("caf\xe9\nna\xefve\n"));
  fs.writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 1, 2, 255, 254, 10]));
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i} \r\n`);
  fs.writeFileSync(path.join(repo, "crlf.txt"), lines.join(""));
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=shout\n");
  // A submodule: a commit of another repository, checked out in the tree as a folder of its own.
  const lib = makeRepo("lib");
  const pinned = git(lib, "rev-parse", "HEAD");
  git(lib, "commit", "-q", "--allow-empty", "-m", "newer");
  const newer = git(lib, "rev-parse", "HEAD");
  git(repo, "add", "-A");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${pinned},sub`);
  git(repo, "commit", "-qm", "files");
  const settings = { "diff.shout.textconv": "tr a-z A-Z <", "color.ui": "always", "diff.noprefix": "true", "diff.context": "0", "diff.submodule": "log", "diff.ignoreSubmodules": "all" };
  for (const [k, v] of Object.entries(settings)) git(repo, "config", k, v);
  const t = makeTree(repo, path.join(home, "wt", "fix"), "fix", "kept");
  const held: Record<string, Buffer> = {
    "old.txt": latin("caf\xe8\nna\xefve\n\xfcber\n"), "new.txt": latin("gar\xe7on, no newline at the end"),
    "crlf.txt": Buffer.from(lines.join("").replace("line 9 ", "edited")),
    "logo.bin": Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 7) % 256)), "caf\u00e9.txt": Buffer.from("caf\u00e9\n"),
  };
  for (const [file, bytes] of Object.entries(held)) fs.writeFileSync(path.join(t.path, file), bytes);
  fs.rmSync(path.join(t.path, "sub"), { recursive: true, force: true });
  git(home, "clone", "-q", lib, path.join(t.path, "sub"));
  expect((await treeChanges(t.path, t.base)).map((c) => c.path)).toContain("sub");
  t.files = [...Object.keys(held), "sub", "work.txt"].map((file) => ({ path: file, verdict: file === "work.txt" ? "both" : "only" })) as TreeReport["files"];
  const only = await treePatch(t, ["only"]);
  const { archived } = await pruneTree(t, repo);

  const name = path.basename(archived!, ".patch");
  for (const [n, patch] of [archived!, path.join(home, "only.patch")].entries()) {
    if (n) fs.writeFileSync(patch, only);
    const back = path.join(home, `back${n}`);
    git(repo, "worktree", "add", "-q", "--detach", back, `${ARCHIVE_BASE_REF_PREFIX}${name}`);
    git(back, "apply", "--index", patch);
    expect(git(back, "rev-parse", ":sub")).toBe(newer);
    for (const [file, bytes] of Object.entries(held)) expect(fs.readFileSync(path.join(back, file)).equals(bytes)).toBe(true);
    expect(fs.existsSync(path.join(back, "work.txt"))).toBe(n === 0);
  }
});
