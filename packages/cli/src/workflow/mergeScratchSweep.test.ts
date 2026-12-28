import { afterEach, describe, expect } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { procReading } from "../processCwds";
import { recordWorkspaceSession, readState } from "../workspace/contract";
import { acquireWorkspace } from "../workspace/lifecycle";
import { treePolicyFile } from "../workspace/treePolicy";
import { acquiredTree, sweepScratchTrees } from "./mergeScratch";
import { at, BARE, GONE, inRepo, leftBehind, removedLine, type Repo } from "./mergeScratch.testkit";

// What keeps a sweep off an old scratch tree although everything in it is landed: somebody in it, a lock, the host's
// never-touch list, an answer that is missing, and whatever changes while it goes.

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

const main = (r: Repo) => at(r, "main");
const stays = (t: { name: string; path: string; branch: string }, sha: string, why: string) => `scratch tree ${t.name} stays at ${t.path}, branch ${t.branch} at ${sha.slice(0, 12)}: ${why}`;
function sleeper(cwd: string, ...args: string[]) {
  const child = args.length ? spawn("sh", ["-c", "sleep 60; :", ...args], { cwd, stdio: "ignore" }) : spawn("sleep", ["60"], { cwd, stdio: "ignore" });
  const stop = () => new Promise<void>((done) => { if (child.exitCode !== null || child.signalCode !== null) return done(); child.once("close", () => done()); child.kill("SIGKILL"); });
  cleanups.push(() => void child.kill("SIGKILL"));
  return stop;
}
function hold(text: string) {
  mkdirSync(dirname(treePolicyFile()), { recursive: true });
  writeFileSync(treePolicyFile(), text);
  cleanups.push(() => rmSync(treePolicyFile(), { force: true }));
}
/** Runs in a tree's release, after it was judged and before its folder is renamed. */
function atRelease(r: Repo, ...run: string[]) {
  mkdirSync(join(r.root, ".codecast"), { recursive: true });
  writeFileSync(join(r.root, ".codecast", "workspace.toml"), `[teardown]\nrun = ${JSON.stringify(run)}\n`);
}
const stateFile = (r: Repo, name: string) => join(r.root, ".codecast", "workspaces", name, "state.json");
/** A tree put back works as before: listed at its path, on its branch, and nothing of it left in the trash. */
function expectWhole(r: Repo, t: { path: string; branch: string }) {
  expect(r.git("-C", t.path, "symbolic-ref", "--short", "HEAD")).toBe(t.branch);
  expect(r.git("worktree", "list", "--porcelain")).toContain(`worktree ${t.path}\n`);
  expect(readdirSync(dirname(t.path)).filter((n) => n.startsWith("_trash-"))).toEqual([]);
}

describe("somebody uses it", () => {
  inRepo("a process whose folder it is, or whose command names a path in it, keeps it; once it ended the tree goes", async (r) => {
    const t = await leftBehind(r);
    const inside = sleeper(t.path);
    await t.sweep();
    await inside();
    const naming = sleeper(r.root, join(t.path, "a.txt"));
    await t.sweep();
    await naming();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    await t.sweep();
    expect(t.stands()).toEqual(GONE);
    expect(t.lines).toEqual([stays(t, at(r, "main"), "a running process sits in it"), stays(t, main(r), "a running process names a path in it"), removedLine(t, main(r))]);
  });

  inRepo("when nobody can say which processes sit in it, it stays", async (r) => {
    const t = await leftBehind(r);
    // A machine without /proc and without lsof.
    const bin = join(r.root, ".git", "bin");
    mkdirSync(bin);
    symlinkSync(spawnSync("which", ["git"], { encoding: "utf-8" }).stdout.trim(), join(bin, "git"));
    const [available, PATH] = [procReading.available, process.env.PATH];
    cleanups.push(() => { procReading.available = available; process.env.PATH = PATH; });
    procReading.available = () => false;
    process.env.PATH = bin;
    await t.sweep();
    expect(t.stands().tree).toBe(true);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain("could not read which processes sit in it");
  });

  inRepo("a session in its record keeps it", async (r) => {
    const t = await leftBehind(r);
    recordWorkspaceSession(r.root, t.name, "11111111-2222-4333-8444-555555555555");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(t.lines).toEqual([stays(t, main(r), "a session acquired it or worked in it")]);
  });

  inRepo("a tree somebody acquired is theirs: its purpose is gone, and the sweep no longer sees it", async (r) => {
    const t = await leftBehind(r);
    const { workspace } = await acquireWorkspace(r.root, t.name, BARE);
    expect(workspace.path).toBe(t.path);
    expect(readState(r.root, t.name)!.purpose).toBeUndefined();
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(t.lines).toEqual([]);
  });
});

describe("it is locked or held", () => {
  inRepo("git worktree lock keeps it, for a sweep and at a station's own end; unlocked it goes", async (r) => {
    const t = await leftBehind(r);
    const lines: string[] = [];
    const mine = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    r.git("worktree", "lock", "--reason", "a look at it", t.path);
    r.git("worktree", "lock", mine.path);
    await t.sweep();
    await mine.release();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(existsSync(mine.path)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEndWith(": it is locked (git worktree lock)");
    r.git("worktree", "unlock", t.path);
    await t.sweep();
    expect(t.stands()).toEqual(GONE);
    expect(t.lines).toEqual([stays(t, main(r), "it is locked (git worktree lock): a look at it"), removedLine(t, main(r))]);
  });

  inRepo("one held path keeps that tree, and says nothing; the tree beside it goes", async (r) => {
    const [held, other] = [await leftBehind(r, "merge-scratch-held"), await leftBehind(r, "merge-scratch-other")];
    hold(JSON.stringify({ hold: { paths: [{ path: held.path, reason: "kept" }] } }));
    await held.sweep();
    expect([held.stands(), other.stands()]).toEqual([{ tree: true, branch: main(r) }, GONE]);
    expect(held.lines).toEqual([removedLine(other, main(r))]);
  });

  inRepo("a never-touch list nobody can read keeps every tree, and says nothing", async (r) => {
    const t = await leftBehind(r);
    hold("{ not json");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(t.lines).toEqual([]);
  });

  inRepo("a hold set while it goes: before the folder is renamed the tree stays, after it the branch stays", async (r) => {
    const text = JSON.stringify({ hold: { host: "kept for a review" } });
    writeFileSync(join(r.root, ".git", "hold.json"), text);
    hold("{}");
    atRelease(r, `cp ${join(r.root, ".git", "hold.json")} ${treePolicyFile()}`);
    const t = await leftBehind(r, "merge-scratch-a");
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain("never-touch list: kept for a review");

    hold("{}");
    rmSync(join(r.root, ".codecast", "workspace.toml"));
    const late = await leftBehind(r, "merge-scratch-b");
    r.git("worktree", "lock", t.path);
    const lines: string[] = [];
    // The line of the removed tree is written once it is gone, before its branch is looked at.
    await sweepScratchTrees(r.root, Date.now(), (l) => { lines.push(l); if (l === removedLine(late, main(r))) hold(text); });
    expect(late.stands()).toEqual({ tree: false, branch: main(r) });
    expect(lines.at(-1)).toBe(`branch ${late.branch} stays, its scratch tree is gone: on this host's never-touch list: kept for a review`);
  });
});

describe("an answer is missing", () => {
  inRepo("a record without a pid or a start time is nobody's to judge: the tree stays, named once", async (r) => {
    const without = async (name: string, purpose: object) => {
      const t = await leftBehind(r, name);
      const state = JSON.parse(readFileSync(stateFile(r, name), "utf-8"));
      writeFileSync(stateFile(r, name), JSON.stringify({ ...state, purpose: { kind: "merge-scratch", ...purpose } }));
      return t;
    };
    const trees = [await without("merge-scratch-no-pid", { started_at: 1 }), await without("merge-scratch-no-start", { pid: spawnSync("true").pid }), await without("merge-scratch-odd-pid", { pid: "12", started_at: 1 })];
    await trees[0].sweep();
    await trees[0].sweep();
    expect(trees.map((t) => t.stands())).toEqual(trees.map(() => ({ tree: true, branch: main(r) })));
    expect(trees[0].lines.sort()).toEqual(trees.map((t) => stays(t, main(r), "its record does not say which process made it, or when")).sort());
  });

  inRepo("a git status that ends well but warns keeps it: a folder it may not read can hold anything", async (r) => {
    const t = await leftBehind(r);
    const shut = join(t.path, "shut");
    mkdirSync(shut);
    writeFileSync(join(shut, "own.txt"), "own\n");
    chmodSync(shut, 0o000);
    cleanups.push(() => { if (existsSync(shut)) chmodSync(shut, 0o755); });
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: t.path, encoding: "utf-8" });
    expect([status.status, status.stdout]).toEqual([0, ""]);
    await t.sweep();
    expect(t.stands()).toEqual({ tree: true, branch: main(r) });
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain("git status warned (warning: could not open directory 'shut/'");
    chmodSync(shut, 0o755);
  });
});

describe("it changes while it goes", () => {
  const changed = (what: string, run: (r: Repo) => string[], why: string, branchMoves = false) => inRepo(`${what}: the tree goes back where it stood, on its branch`, async (r) => {
    atRelease(r, ...run(r));
    const t = await leftBehind(r);
    const before = main(r);
    cleanups.push(() => { try { process.kill(Number(readFileSync(join(r.root, ".git", "late.pid"), "utf-8")), "SIGKILL"); } catch { /* none */ } });
    await t.sweep();
    const now = t.stands();
    expect(now.tree).toBe(true);
    expect(now.branch !== before).toBe(branchMoves);
    expectWhole(r, t);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain(why);
  });
  changed("a file is written", () => ["echo late > late.txt"], "files were written as it was being removed; uncommitted: late.txt");
  changed("a commit is made", () => ["git -c core.hooksPath=/dev/null commit -q --allow-empty -m late"], " as it was being removed", true);
  changed("a process starts in it", (r) => [`sh -c 'sleep 60 >/dev/null 2>&1 & echo $! > ${join(r.root, ".git", "late.pid")}'`], "a running process sits in it");
  changed("it is locked", (r) => [`git -C ${r.root} worktree lock "$PWD"`], "it was locked as it was being removed");
  changed("somebody takes it over", (r) => [`perl -pi -e 's/"kind": "merge-scratch"/"kind": "theirs"/' ${stateFile(r, "merge-scratch-old")}`], "somebody took it over as it was being removed");

  inRepo("two sweeps at once remove each tree once, with one line, and neither says it stays", async (r) => {
    const trees = [await leftBehind(r, "merge-scratch-a"), await leftBehind(r, "merge-scratch-b"), await leftBehind(r, "merge-scratch-c")];
    await Promise.all([trees[0].sweep(), trees[1].sweep()]);
    // One the other sweep was working on is left to it.
    await trees[0].sweep();
    expect(trees.map((t) => t.stands())).toEqual([GONE, GONE, GONE]);
    expect([...trees[0].lines, ...trees[1].lines].sort()).toEqual(trees.map((t) => removedLine(t, main(r))));
  });
});

describe("a station's own end", () => {
  inRepo("names the changed and untracked files that go with its tree, three and a count, and lets it go", async (r) => {
    const lines: string[] = [];
    const tree = await acquiredTree(r.root, "HEAD", (l) => lines.push(l));
    writeFileSync(join(tree.path, "a.txt"), "changed\n");
    for (const n of ["b", "c", "d", "e"]) writeFileSync(join(tree.path, `${n}.txt`), "new\n");
    const name = tree.path.split("/").at(-1);
    await tree.release();
    expect(existsSync(tree.path)).toBe(false);
    expect(r.git("branch", "--list", "codecast/*")).toBe("");
    expect(lines).toEqual([`scratch tree ${name} is gone, and with it its uncommitted files: a.txt, b.txt, c.txt and 2 more`]);
  });
});
