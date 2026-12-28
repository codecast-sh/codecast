import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { committedTaskBranch } from "../flowRunSubject";
import { runShell } from "../land/shipCheckout";
import { treePolicyFile } from "../workspace/treePolicy";
import { acquiredTree, holderGone, noteLanded, SCRATCH_STALE_MS, shutDown, sweepScratchTrees, takeMergeLock, trackStep } from "./mergeScratch";
import { setup as mergeWorld } from "./mergeStation.testkit";

// What the Merge station holds on its machine: which scratch trees its sweep
// may remove (only its own, only old ones, only a dead maker's), a checkout
// lock that two waiters cannot both take over, and a step stopped as a whole
// process group before its tree goes.

function repo() {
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
type Repo = ReturnType<typeof repo>;

const deadPid = () => spawnSync("true").pid!;

describe("sweepScratchTrees", () => {
  test("removes only the station's own trees that are old and whose maker died; a person's merge-* worktree and branch stay", async () => {
    const r = repo();
    try {
      const { acquireWorkspace } = await import("../workspace/lifecycle.js");
      const { listStates } = await import("../workspace/contract.js");
      const now = Date.now();
      const base = { noPorts: true, skipSetup: true, skipHooks: true, skipBrowser: true, startPoint: "HEAD" };
      // A person's: hand-made with no state (as the main checkout's merge-auth is), and one acquired under a merge-* name.
      r.git("worktree", "add", "-q", "-b", "jb/merge-auth", join(r.root, ".codecast", "worktrees", "merge-auth"));
      await acquireWorkspace(r.root, "merge-auth-fix", { ...base, branch: "jb/merge-auth-fix" });
      // The station's: old with a dead maker (swept), young (a step may still run there), and old with a live maker.
      const scratch = (name: string, pid: number, age: number) => acquireWorkspace(r.root, name, { ...base, branch: `codecast/${name}`, purpose: { kind: "merge-scratch", pid, started_at: now - age } });
      await scratch("merge-scratch-old", deadPid(), SCRATCH_STALE_MS + 60_000);
      await scratch("merge-scratch-young", deadPid(), 10 * 60_000);
      await scratch("merge-scratch-live", process.pid, SCRATCH_STALE_MS + 60_000);
      // Marked as the station's but not named as one: not swept either.
      await acquireWorkspace(r.root, "merge-oddly-marked", { ...base, branch: "jb/merge-oddly-marked", purpose: { kind: "merge-scratch", pid: deadPid(), started_at: now - SCRATCH_STALE_MS - 60_000 } });

      await sweepScratchTrees(r.root, now);

      expect(listStates(r.root).map((s) => s.name).sort()).toEqual(["merge-auth-fix", "merge-oddly-marked", "merge-scratch-live", "merge-scratch-young"]);
      expect(existsSync(join(r.root, ".codecast", "worktrees", "merge-auth", "a.txt"))).toBe(true);
      expect(r.git("branch", "--list", "--format=%(refname:short)").split("\n").sort()).toEqual(["codecast/merge-scratch-live", "codecast/merge-scratch-young", "jb/merge-auth", "jb/merge-auth-fix", "jb/merge-oddly-marked", "main"]);
    } finally { r.done(); }
  }, { timeout: 120_000 });
});

const BARE = { noPorts: true, skipSetup: true, skipHooks: true, skipBrowser: true };
const KEPT = "refs/codecast/kept/codecast/";
const at = (r: Repo, ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: r.root, encoding: "utf-8" }).stdout.trim();
const keptRefs = (r: Repo) => r.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/codecast/kept/").split("\n").filter(Boolean);
/** A commit of `files` on whatever `dir` has checked out. */
function commitIn(r: Repo, dir: string, files: Record<string, string>, message = "work"): string {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  r.git("-C", dir, "add", ...Object.keys(files));
  r.git("-C", dir, "commit", "-q", "-m", message);
  return r.git("-C", dir, "rev-parse", "HEAD");
}
/** Land `files` on origin's main as a commit of its own, as a squash does, and fetch it. */
function landOnMain(r: Repo, files: Record<string, string>): string {
  const sha = commitIn(r, r.root, files, "landed");
  r.git("push", "-q", "origin", "main");
  r.git("fetch", "-q", "origin");
  return sha;
}
/** Land `sha` by a push to origin's URL, as the token push does: this checkout's origin/main does not move. */
function landByUrl(r: Repo, sha: string): void {
  const before = at(r, "origin/main");
  r.git("push", "-q", `file://${r.git("remote", "get-url", "origin")}`, `${sha}:refs/heads/main`);
  expect(at(r, "origin/main")).toBe(before);
  noteLanded(sha);
}
/** A scratch tree a station left behind: old, its maker dead. */
async function leftBehind(r: Repo, name = "merge-scratch-old") {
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
const GONE = { tree: false, branch: "" };

describe("a scratch tree and the commits only it holds", () => {
  const T = { timeout: 120_000 };
  const inRepo = (what: string, fn: (r: Repo) => Promise<void>) => test(what, async () => { const r = repo(); try { await fn(r); } finally { noteLanded(null); r.done(); } }, T);

  inRepo("an old tree with a commit of its own stays in place with its branch, named once with what it holds", async (r) => {
    const t = await leftBehind(r);
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    writeFileSync(join(t.path, "draft.txt"), "draft\n");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: own });
    expect(t.lines).toEqual([`scratch tree ${t.name} stays at ${t.path}, branch ${t.branch} at ${own.slice(0, 12)}: ${own.slice(0, 12)} is not known to be on origin/main; uncommitted: draft.txt`]);
    expect(keptRefs(r)).toEqual([]);
  });

  inRepo("a landed tree with a changed or an untracked file stays; one with only an ignored file goes", async (r) => {
    writeFileSync(join(r.root, ".git", "info", "exclude"), "*.log\n.codecast/\n");
    const [changed, untracked, ignored] = [await leftBehind(r, "merge-scratch-changed"), await leftBehind(r, "merge-scratch-untracked"), await leftBehind(r, "merge-scratch-ignored")];
    writeFileSync(join(changed.path, "a.txt"), "changed\n");
    writeFileSync(join(untracked.path, "draft.txt"), "draft\n");
    writeFileSync(join(ignored.path, "step.log"), "log\n");
    const main = at(r, "main");
    await changed.sweep();
    expect([changed.stands(), untracked.stands(), ignored.stands()]).toEqual([{ tree: true, branch: main }, { tree: true, branch: main }, GONE]);
    const line = (t: typeof changed, file: string) => `scratch tree ${t.name} stays at ${t.path}, branch ${t.branch} at ${main.slice(0, 12)}: uncommitted: ${file}`;
    expect(changed.lines.sort()).toEqual([line(changed, "a.txt"), line(untracked, "draft.txt")]);
  });

  inRepo("a landed tree whose git status fails stays, and says so", async (r) => {
    const t = await leftBehind(r);
    writeFileSync(join(r.git("-C", t.path, "rev-parse", "--absolute-git-dir"), "index"), "no index\n");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: at(r, "main") });
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain("git status failed (");
  });

  inRepo("a tree that stays is named once, and again only when its commit or the reason changes", async (r) => {
    const t = await leftBehind(r);
    commitIn(r, t.path, { "own.txt": "one\n" });
    await t.sweep();
    await t.sweep();
    expect(t.lines).toHaveLength(1);
    const second = commitIn(r, t.path, { "own.txt": "two\n" });
    await t.sweep();
    await t.sweep();
    expect(t.lines).toHaveLength(2);
    expect(t.lines[1]).toContain(`at ${second.slice(0, 12)}`);
    // Nothing of the note lies in the tree, where it would count as uncommitted.
    expect(r.git("-C", t.path, "status", "--porcelain")).toBe("");
    writeFileSync(join(t.path, "draft.txt"), "draft\n");
    await t.sweep();
    expect(t.lines).toHaveLength(3);
    // A note that cannot be written repeats the line and stops nothing.
    const note = join(r.root, ".codecast", "workspaces", t.name, "scratch-stays.txt");
    rmSync(note);
    mkdirSync(note);
    await t.sweep();
    await t.sweep();
    expect(t.lines).toHaveLength(5);
  });

  inRepo("a pushed branch of the same commit does not make it safe: only origin's default branch does", async (r) => {
    const t = await leftBehind(r);
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    r.git("push", "-q", "origin", `${own}:refs/heads/change`);
    r.git("fetch", "-q", "origin");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: own });
  });

  inRepo("one whose commits origin's default branch holds goes, with its branch", async (r) => {
    const t = await leftBehind(r);
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    r.git("merge", "-q", "--ff-only", own);
    r.git("push", "-q", "origin", "main");
    r.git("fetch", "-q", "origin");
    await t.sweep();
    expect(t.stands()).toEqual(GONE);
    expect(t.lines).toEqual([]);
  });

  inRepo("a commit whose content landed by squash goes", async (r) => {
    const t = await leftBehind(r);
    commitIn(r, t.path, { "own.txt": "one\n" });
    commitIn(r, t.path, { "own.txt": "two\n" });
    landOnMain(r, { "own.txt": "two\n" });
    await t.sweep();
    expect(t.stands()).toEqual(GONE);
    expect(t.lines).toEqual([]);
  });

  inRepo("a branch left at the first round's rebase goes once the second round landed its content", async (r) => {
    const t = await leftBehind(r);
    const first = commitIn(r, t.path, { "own.txt": "own\n" });
    landOnMain(r, { "other.txt": "main moved\n" });
    // The second round rebases onto the new main, detached; the branch stays at the first round's commit.
    r.git("-C", t.path, "checkout", "-q", "--detach", "origin/main");
    r.git("-C", t.path, "cherry-pick", first);
    landOnMain(r, { "own.txt": "own\n" });
    expect(at(r, `refs/heads/${t.branch}`)).toBe(first);
    await t.sweep();
    expect(t.stands()).toEqual(GONE);
    expect(t.lines).toEqual([]);
  });

  inRepo("a release that fails keeps the tree and its branch, with the error", async (r) => {
    const t = await leftBehind(r);
    // A worktree inside it with uncommitted work refuses the release.
    const inner = join(t.path, ".codecast", "worktrees", "inner");
    r.git("worktree", "add", "-q", "-b", "inner", inner);
    writeFileSync(join(inner, "draft.txt"), "draft\n");
    // Detached, git itself would no longer refuse to delete the branch.
    r.git("-C", t.path, "checkout", "-q", "--detach");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: at(r, "main") });
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain("it could not be released (");
    expect(t.lines[0]).toContain("inner inside it stays");
  });

  inRepo("a branch that moves between the check and its delete stays", async (r) => {
    mkdirSync(join(r.root, ".codecast"), { recursive: true });
    // Runs inside the release, after the check: the branch gets a commit then.
    writeFileSync(join(r.root, ".codecast", "workspace.toml"), `[teardown]\nrun = ["git -c core.hooksPath=/dev/null commit -q --allow-empty -m late"]\n`);
    const t = await leftBehind(r);
    await t.sweep();
    const now = t.stands();
    expect(now.tree).toBe(false);
    expect(r.git("log", "-1", "--format=%s", now.branch)).toBe("late");
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toStartWith(`branch ${t.branch} stays, its scratch tree is gone: `);
  });

  inRepo("a tree detached on a commit of its own stays, though its branch is landed", async (r) => {
    const t = await leftBehind(r);
    r.git("-C", t.path, "checkout", "-q", "--detach");
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: at(r, "main") });
    expect(r.git("-C", t.path, "rev-parse", "HEAD")).toBe(own);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain(`its HEAD ${own.slice(0, 12)} is not known to be on origin/main`);
  });

  inRepo("a folder that lost its .git link is judged by git's own record of it, never by the checkout around it", async (r) => {
    const t = await leftBehind(r);
    r.git("-C", t.path, "checkout", "-q", "--detach");
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    rmSync(join(t.path, ".git"));
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: at(r, "main") });
    expect(t.lines[0]).toContain(own.slice(0, 12));
  });

  inRepo("on a held machine neither the sweep nor a station's end touches a tree or a branch", async (r) => {
    const swept = await leftBehind(r);
    const lines: string[] = [];
    const mine = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    // Detached, so git itself would let their branches be deleted.
    for (const p of [swept.path, mine.path]) r.git("-C", p, "checkout", "-q", "--detach");
    // A landing origin/main does not show yet: a fetch here would move it.
    landByUrl(r, commitIn(r, mine.path, { "own.txt": "own\n" }));
    const before = r.git("for-each-ref");
    mkdirSync(dirname(treePolicyFile()), { recursive: true });
    writeFileSync(treePolicyFile(), JSON.stringify({ hold: { host: "kept for a review" } }));
    try {
      await swept.sweep();
      await mine.release();
    } finally { rmSync(treePolicyFile()); }
    expect(r.git("for-each-ref")).toBe(before);
    expect(swept.stands().tree).toBe(true);
    expect(existsSync(join(mine.path, "a.txt"))).toBe(true);
    expect(swept.lines).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("never-touch list: kept for a review");
  });

  inRepo("a station's tree at its end: landed, tree and branch go; not landed, the tree goes and the branch moves to a kept ref", async (r) => {
    const lines: string[] = [];
    const landed = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    await landed.release();
    expect(existsSync(landed.path)).toBe(false);
    expect(r.git("branch", "--list", "codecast/*")).toBe("");
    expect([lines, keptRefs(r)]).toEqual([[], []]);

    const tree = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    const own = commitIn(r, tree.path, { "own.txt": "own\n" });
    const branch = r.git("-C", tree.path, "symbolic-ref", "--short", "HEAD");
    await tree.release();
    expect(existsSync(tree.path)).toBe(false);
    expect(r.git("branch", "--list", "codecast/*")).toBe("");
    const ref = `refs/codecast/kept/${branch}/${own.slice(0, 12)}`;
    expect(keptRefs(r)).toEqual([`${ref} ${own}`]);
    expect(lines).toEqual([`branch ${branch} is now ${ref} at ${own.slice(0, 12)}: ${own.slice(0, 12)} is not known to be on origin/main`]);
    // `cast ws archived` lists archived trees, which this is not.
    const { listKept } = await import("../worktreeArchive");
    expect(await listKept(r.root)).toEqual([]);
  });

  inRepo("a landing pushed to origin's URL, which leaves origin/main behind, leaves no kept ref, no branch and no line", async (r) => {
    const lines: string[] = [];
    const tree = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    const own = commitIn(r, tree.path, { "own.txt": "own\n" });
    landByUrl(r, own);
    await tree.release();
    expect(existsSync(tree.path)).toBe(false);
    expect([lines, keptRefs(r), r.git("branch", "--list", "codecast/*")]).toEqual([[], [], ""]);
    expect(at(r, "origin/main")).toBe(own);
  });

  inRepo("when that fetch fails, the commit is kept as one that has not landed", async (r) => {
    const lines: string[] = [];
    const tree = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    const own = commitIn(r, tree.path, { "own.txt": "own\n" });
    landByUrl(r, own);
    r.git("remote", "set-url", "origin", join(r.root, "no-such-origin"));
    await tree.release();
    expect(existsSync(tree.path)).toBe(false);
    expect(keptRefs(r).map((l) => l.split(" ")[1])).toEqual([own]);
    expect(lines).toHaveLength(1);
  });

  inRepo("a run that has not landed, and the sweep, fetch nothing", async (r) => {
    const t = await leftBehind(r);
    const own = commitIn(r, t.path, { "own.txt": "own\n" });
    const before = at(r, "origin/main");
    landByUrl(r, own);
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: own });
    noteLanded(null);
    const tree = await acquiredTree(r.root, own, () => {});
    await tree.release();
    expect(keptRefs(r).map((l) => l.split(" ")[1])).toEqual([own]);
    expect(at(r, "origin/main")).toBe(before);
  });

  inRepo("a station's tree detached on a commit of its own: that commit gets a kept ref before the tree goes", async (r) => {
    const lines: string[] = [];
    const tree = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    r.git("-C", tree.path, "checkout", "-q", "--detach");
    const own = commitIn(r, tree.path, { "own.txt": "own\n" });
    await tree.release();
    expect(existsSync(tree.path)).toBe(false);
    expect(r.git("branch", "--list", "codecast/*")).toBe("");
    expect(keptRefs(r).map((l) => l.split(" ")[1])).toEqual([own]);
    expect(lines).toHaveLength(1);

    // When that ref cannot be written, the tree stays.
    const stuck = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    const name = r.git("-C", stuck.path, "symbolic-ref", "--short", "HEAD").replace("codecast/", "");
    r.git("-C", stuck.path, "checkout", "-q", "--detach");
    const second = commitIn(r, stuck.path, { "own.txt": "second\n" });
    r.git("update-ref", `${KEPT}${name}/${second.slice(0, 12)}`, own);
    await stuck.release();
    expect(r.git("-C", stuck.path, "rev-parse", "HEAD")).toBe(second);
    expect(at(r, `refs/heads/codecast/${name}`)).not.toBe("");
    expect(lines).toHaveLength(2);
  });

  test("a refused merge leaves one kept ref and no branch, and the task's search still finds only its real branch", async () => {
    const s = mergeWorld();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n", "feat: a route (ct-4102)");
      s.ci(head);
      let rebased = "", tree = "";
      const r = await s.run({ scratch: undefined, runStep: async (_cmd, cwd) => { tree = cwd; rebased = s.git(cwd, "rev-parse", "HEAD"); return { code: 1, output: "no" }; } });
      expect(r.code).not.toBe(0);
      expect(tree).toContain("merge-scratch-");
      expect(existsSync(tree)).toBe(false);
      expect(s.git(s.work, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
      expect(s.git(s.work, "branch", "--list", "--format=%(refname:short)").split("\n").sort()).toEqual(["change", "main"]);
      expect(s.git(s.work, "for-each-ref", "--format=%(objectname)", KEPT).split("\n")).toEqual([rebased]);
      expect(await committedTaskBranch(s.work, "ct-4102")).toEqual({ branch: "change", found: "its commits ahead of origin/main name ct-4102" });
    } finally { s.done(); }
  }, T);

  inRepo("the move is all or nothing", async (r) => {
    const { moveBranchToKept } = await import("./mergeScratch");
    r.git("checkout", "-q", "-b", "codecast/b");
    const own = commitIn(r, r.root, { "own.txt": "own\n" });
    r.git("checkout", "-q", "main");
    const ref = `${KEPT}b/${own.slice(0, 12)}`;
    const lines: string[] = [];
    const move = (sha = own) => moveBranchToKept(r.root, "codecast/b", sha, "why", (l) => lines.push(l));
    // The kept name is taken by another commit: neither ref changes.
    r.git("update-ref", ref, "main");
    let before = r.git("for-each-ref");
    expect(await move()).toBe(false);
    expect(r.git("for-each-ref")).toBe(before);
    // The branch moved since it was judged: no kept ref is made.
    r.git("update-ref", "-d", ref);
    before = r.git("for-each-ref");
    expect(await move(at(r, "main"))).toBe(false);
    expect(r.git("for-each-ref")).toBe(before);
    expect(lines.every((l) => l.startsWith("branch codecast/b stays at "))).toBe(true);
    // One already there at the same commit is fine.
    r.git("update-ref", ref, own);
    expect(await move()).toBe(true);
    expect([at(r, ref), at(r, "refs/heads/codecast/b")]).toEqual([own, ""]);
  });
});

describe("takeMergeLock", () => {
  test("a lock left by a dead holder is taken over by exactly one of the waiters at a time", async () => {
    const r = repo();
    try {
      mkdirSync(join(r.root, ".git", "codecast"), { recursive: true });
      writeFileSync(join(r.root, ".git", "codecast", "merge.lock"), String(deadPid()));
      const log = join(r.root, "held.log");
      const script = join(r.root, "waiter.ts");
      writeFileSync(script, `
import { appendFileSync } from "node:fs";
import { takeMergeLock } from ${JSON.stringify(join(import.meta.dir, "mergeScratch.ts"))};
const release = await takeMergeLock(${JSON.stringify(r.root)}, () => {});
appendFileSync(${JSON.stringify(log)}, "in " + Date.now() + "\\n");
await new Promise((res) => setTimeout(res, 800));
appendFileSync(${JSON.stringify(log)}, "out " + Date.now() + "\\n");
release();
`);
      const waiters = [0, 1, 2].map(() => new Promise<number>((res) => spawn("bun", [script], { stdio: "ignore" }).on("close", (c) => res(c ?? 1))));
      expect(await Promise.all(waiters)).toEqual([0, 0, 0]);
      // Strictly alternating: no waiter got in while another held it.
      expect(readFileSync(log, "utf-8").trim().split("\n").map((l) => l.split(" ")[0])).toEqual(["in", "out", "in", "out", "in", "out"]);
      expect(existsSync(join(r.root, ".git", "codecast", "merge.lock"))).toBe(false);
    } finally { r.done(); }
  }, { timeout: 60_000 });

  test("a lock whose pid a later process reused (another start time) is no holder's, and is taken over", async () => {
    const r = repo();
    try {
      mkdirSync(join(r.root, ".git", "codecast"), { recursive: true });
      // This very process's pid, but a start time from before it began: the reboot-reused-pid case.
      const planted = `${process.pid} Mon Jan  1 00:00:00 2001`;
      writeFileSync(join(r.root, ".git", "codecast", "merge.lock"), planted);
      const said: string[] = [];
      const release = await takeMergeLock(r.root, (l) => said.push(l));
      expect(said).toEqual([]);
      const held = readFileSync(join(r.root, ".git", "codecast", "merge.lock"), "utf-8");
      expect(held.startsWith(`${process.pid} `)).toBe(true);
      // The start time is rewritten to this process's; match on it, since the pid itself may contain "2001".
      expect(held).not.toBe(planted);
      expect(held.slice(`${process.pid} `.length)).not.toContain("2001");
      release();
    } finally { r.done(); }
  }, { timeout: 30_000 });

  test("a holder this user may not signal (EPERM) is alive, and a ps that answers nothing proves nothing", () => {
    const launchd = spawnSync("ps", ["-o", "lstart=", "-p", "1"], { encoding: "utf-8" }).stdout.trim().replace(/\s+/g, " ");
    expect(holderGone(`1 ${launchd}`, "/nonexistent")).toBe(false);
    expect(holderGone("1", "/nonexistent")).toBe(false);
    // A dead pid is gone whatever start time it names.
    expect(holderGone(`${deadPid()} ${launchd}`, "/nonexistent")).toBe(true);
  });

  test("a live holder is waited on, named once", async () => {
    const r = repo();
    try {
      const holder = spawn("sleep", ["2"]);
      mkdirSync(join(r.root, ".git", "codecast"), { recursive: true });
      writeFileSync(join(r.root, ".git", "codecast", "merge.lock"), String(holder.pid));
      const said: string[] = [];
      const release = await takeMergeLock(r.root, (l) => said.push(l));
      expect(said).toEqual([`waiting for the merge already running in this checkout (pid ${holder.pid}) to finish`]);
      expect(readFileSync(join(r.root, ".git", "codecast", "merge.lock"), "utf-8")).toMatch(new RegExp(`^${process.pid} \\S`));
      release();
    } finally { r.done(); }
  }, { timeout: 30_000 });
});

describe("shutDown", () => {
  test("stops the running step's whole process group, then releases its tree", async () => {
    const r = repo();
    try {
      let pid = 0;
      const ran = runShell("sleep 30 & sleep 30; wait", r.root, () => {}, {}, (child) => { pid = child.pid!; trackStep(child); });
      await new Promise((res) => setTimeout(res, 300));
      let released = false;
      expect(await shutDown(async () => { released = true; }, 10_000)).toBe(true);
      expect(released).toBe(true);
      await ran;
      expect(() => process.kill(-pid, 0)).toThrow();
    } finally { r.done(); }
  }, { timeout: 30_000 });

  test("a station stopped after its merge landed releases its tree and says the sha with exit 0, not 'not merged'", async () => {
    const r = repo();
    try {
      const script = join(r.root, "stopped.ts");
      writeFileSync(script, `
import { acquiredTree, noteLanded, noteRestoring } from ${JSON.stringify(join(import.meta.dir, "mergeScratch.ts"))};
await acquiredTree(${JSON.stringify(r.root)}, "HEAD");
noteLanded("${"f".repeat(40)}");
noteRestoring("sending convex again from main after the merge");
process.kill(process.pid, "SIGTERM");
await new Promise((res) => setTimeout(res, 20_000));
`);
      const child = spawnSync("bun", [script], { encoding: "utf-8", timeout: 40_000 });
      expect(child.status).toBe(0);
      expect(child.stdout.trim().split("\n").pop()).toBe("f".repeat(40));
      // Stopped mid-restore, it says what production may be left on.
      expect(child.stdout).toContain("stopped while sending convex again from main after the merge: production may run a backend the default branch lacks");
      const { listStates } = await import("../workspace/contract.js");
      expect(listStates(r.root)).toEqual([]);
    } finally { r.done(); }
  }, { timeout: 60_000 });

  test("a step that will not stop keeps its tree, for the age-based sweep", async () => {
    const r = repo();
    let pid = 0;
    try {
      void runShell("trap '' TERM; sleep 20", r.root, () => {}, {}, (child) => { pid = child.pid!; trackStep(child); });
      await new Promise((res) => setTimeout(res, 300));
      let released = false;
      expect(await shutDown(async () => { released = true; }, 500)).toBe(false);
      expect(released).toBe(false);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      r.done();
    }
  }, { timeout: 30_000 });

  test("a job of the step's that writes elsewhere and will not stop keeps the tree, though the step's output has closed", async () => {
    const r = repo();
    let pid = 0;
    try {
      const ran = runShell("( trap '' TERM; exec sleep 20 ) >/dev/null 2>&1 & sleep 20; wait", r.root, () => {}, {}, (child) => { pid = child.pid!; trackStep(child); });
      await new Promise((res) => setTimeout(res, 300));
      let released = false;
      expect(await shutDown(async () => { released = true; }, 500)).toBe(false);
      expect(released).toBe(false);
      await ran;
      expect(() => process.kill(-pid, 0)).not.toThrow();
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      r.done();
    }
  }, { timeout: 30_000 });
});
