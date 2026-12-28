import { afterAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { LANDED_REF } from "./remote/session-move.js";
import { moveToTrash, SWEEPING_PREFIX, TRASH_GRACE_MS, TRASH_PREFIX } from "./workspace/trash.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

// The slow-rm test leaves its delete running past its own end; a lock dir per test keeps it from holding the next one's.
const presetLockDir = process.env.CODECAST_TRASH_SWEEP_LOCK_DIR;
afterAll(() => {
  if (presetLockDir === undefined) delete process.env.CODECAST_TRASH_SWEEP_LOCK_DIR;
  else process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = presetLockDir;
});
beforeEach(() => {
  process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = fs.mkdtempSync(path.join(presetLockDir ?? os.tmpdir(), "host-sweep-lock-"));
});

function world() {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-sweep-")));
  const repo = path.join(work, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  // A move landing: a clone with what was handed over recorded, as gitPushWorktree leaves it.
  const clone = (name: string) => {
    const dir = path.join(work, name);
    execFileSync("git", ["clone", "-q", repo, dir]);
    git(dir, "update-ref", LANDED_REF, "HEAD");
    return dir;
  };
  return { work, repo, clone };
}

test("move clones: an unused clean one goes; in use, dirty, stashed or host-committed ones stay; the main checkout is never touched", async () => {
  const { work, repo, clone } = world();
  const clean = clone("repo-mv-aaaa");
  const used = clone("repo-mv-bbbb");
  const dirty = clone("repo-mv-cccc");
  fs.writeFileSync(path.join(dirty, "a.txt"), "edited\n");
  const committed = clone("repo-mv-dddd");
  fs.writeFileSync(path.join(committed, "b.txt"), "host work\n");
  git(committed, "add", "-A");
  git(committed, "commit", "-qm", "work made on the host");
  const stashed = clone("repo-mv-eeee");
  fs.writeFileSync(path.join(stashed, "a.txt"), "parked\n");
  git(stashed, "stash", "-q");
  const unrecorded = path.join(work, "repo-mv-ffff");
  execFileSync("git", ["clone", "-q", repo, unrecorded]);

  const r = await sweepHostDisk({ workDir: work, inUsePaths: [path.join(used, "sub")], processCwds: async () => [], processArgs: async () => [], log: () => {} });
  expect(r.released).toEqual([clean]);
  expect(Object.fromEntries(r.kept.map((k) => [path.basename(k.path), k.reason]))).toEqual({
    "repo-mv-cccc": "uncommitted changes", "repo-mv-dddd": "commits made on this host", "repo-mv-eeee": "stashed work", "repo-mv-ffff": "no record of what the move landed",
  });
  expect([fs.existsSync(clean), fs.existsSync(used), fs.existsSync(repo)]).toEqual([false, true, true]);
});

test("worktrees are swept in checkouts kept outside ~/work too", async () => {
  const { work } = world();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-sweep-home-"));
  const checkout = path.join(home, "src", "repo");
  fs.mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(checkout, "a.txt"), "a\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "base");
  const wt = path.join(checkout, ".codecast", "worktrees", "done");
  git(checkout, "worktree", "add", "-q", "-b", "done", wt);
  const r = await sweepHostDisk({ workDir: work, checkouts: [checkout], inUsePaths: [], processCwds: async () => [], processArgs: async () => [], log: () => {} });
  expect(r.released.concat(r.kept.map((k) => k.path))).toContain(wt);
});

test("a line run's worktree goes once no live run works in it; what it left uncommitted is committed onto its branch, which stays (2026-10-24, ct-99146)", async () => {
  const { work, repo } = world();
  const tree = (name: string, runId: string) => {
    const wt = path.join(repo, ".codecast", "worktrees", name);
    git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, wt);
    fs.writeFileSync(path.join(wt, "fix.txt"), "unmerged\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "the run's fix");
    fs.writeFileSync(path.join(wt, "scratch.log"), "left over");
    fs.mkdirSync(path.join(repo, ".git", "cast-line", name, "runs"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "cast-line", name, "runs", `${runId}.json`), JSON.stringify({ run_id: runId, context: { worktree: name } }));
    return wt;
  };
  const failed = tree("agentwatch-ct-1", "run_failed");
  const live = tree("agentwatch-ct-2", "run_live");
  const { runTreesInUseVia } = await import("./worktreeGc.js");
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [], runTreesInUse: runTreesInUseVia(async () => new Set(["run_live"])), processCwds: async () => [], processArgs: async () => [], log: () => {} });
  expect(r.released).toEqual([failed]);
  // The released tree's trash is listed as kept while its detached rm still runs.
  expect(r.kept.filter((k) => !path.basename(k.path).startsWith(TRASH_PREFIX))).toEqual([{ path: live, reason: "a live run works in it" }]);
  expect(git(repo, "branch", "--list", "codecast/agentwatch-ct-1")).toContain("codecast/agentwatch-ct-1");
  expect(git(repo, "show", "codecast/agentwatch-ct-1:scratch.log")).toBe("left over");
});

test("a tree the sweep releases counts as released while its idle-priority delete still runs, never also as kept", async () => {
  const { work, repo } = world();
  // A busy disk holds an idle-class rm back: here the priority tool waits before it deletes.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "slow-rm-"));
  for (const tool of ["ionice", "taskpolicy"]) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nwhile [ $# -gt 0 ] && [ "$1" != rm ]; do shift; done\nsleep 5\nexec "$@"\n', { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const wt = path.join(repo, ".codecast", "worktrees", "agentwatch-ct-3");
    git(repo, "worktree", "add", "-q", "-b", "codecast/agentwatch-ct-3", wt);
    fs.mkdirSync(path.join(repo, ".git", "cast-line", "agentwatch-ct-3", "runs"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "cast-line", "agentwatch-ct-3", "runs", "run_done.json"), JSON.stringify({ run_id: "run_done", context: { worktree: "agentwatch-ct-3" } }));
    const { runTreesInUseVia } = await import("./worktreeGc.js");
    const r = await sweepHostDisk({ workDir: work, inUsePaths: [], runTreesInUse: runTreesInUseVia(async () => new Set()), processCwds: async () => [], processArgs: async () => [], log: () => {} });
    expect(r.released).toEqual([wt]);
    expect(fs.readdirSync(path.dirname(wt)).filter((n) => n.startsWith("_trash-"))).toHaveLength(1);
    expect(r.kept).toEqual([]);
  } finally {
    process.env.PATH = PATH;
  }
});

test("a destroyed worktree is deleted once its grace is over, with no git probe; a fresh one waits (line-2, 2026-11-21)", async () => {
  const { work, repo } = world();
  const root = path.join(repo, ".codecast", "worktrees");
  const destroyed = (name: string) => {
    const wt = path.join(root, name);
    git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, wt);
    fs.writeFileSync(path.join(wt, "left.txt"), "uncommitted\n");
    const trash = moveToTrash(wt);
    git(repo, "worktree", "prune");
    return trash;
  };
  const old = destroyed("run-a");
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  const fresh = destroyed("run-b");
  // A claim an acquire's detached rm is still deleting is kept, and said so.
  const claimed = path.join(root, `${SWEEPING_PREFIX}c1`);
  fs.mkdirSync(claimed, { recursive: true });
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [], log: () => {} });
  expect(r.released).toEqual([old]);
  expect(r.kept).toEqual(expect.arrayContaining([
    { path: fresh, reason: "destroyed under 5 min ago" },
    { path: claimed, reason: "an earlier sweep is deleting it" },
  ]));
  expect(r.kept).toHaveLength(2);
  expect([fs.existsSync(old), fs.existsSync(fresh)]).toEqual([false, true]);
});

test("a worktree that vanishes while the sweep reads its neighbours stops nothing: the later trees and every root's trash still go (union-line-1, 2026-12-21)", async () => {
  const { work, repo } = world();
  const root = path.join(repo, ".codecast", "worktrees");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  for (const name of ["a", "b", "c"]) git(repo, "worktree", "add", "-q", "-b", `codecast/${name}`, path.join(root, name));
  // A second checkout, swept after the first, whose own trash is due.
  const checkout = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "host-sweep-home-")), "repo");
  execFileSync("git", ["clone", "-q", repo, checkout]);
  const gone = path.join(checkout, ".codecast", "worktrees", "gone");
  fs.mkdirSync(gone, { recursive: true });
  const old = moveToTrash(gone);
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  // The names are read by the time the first tree asks who sits in it: whichever of the others comes next has gone.
  let vanished = "";
  const processCwds = async () => {
    if (vanished) return [];
    const names = fs.readdirSync(root).filter((n) => !n.startsWith(TRASH_PREFIX));
    vanished = path.join(root, names[1]);
    fs.rmSync(vanished, { recursive: true });
    return [];
  };
  const r = await sweepHostDisk({ workDir: work, checkouts: [checkout], inUsePaths: [], processCwds, processArgs: async () => [], log: () => {} });
  const left = ["a", "b", "c"].map((n) => path.join(root, n)).filter((p) => p !== vanished);
  expect(r.released.sort()).toEqual([...left, old].sort());
  expect(fs.existsSync(old)).toBe(false);
}, 30_000);

test("trash left under a worktree that is kept goes too (codecast-browser, 2026-12-21)", async () => {
  const { work, repo } = world();
  const parent = path.join(repo, ".codecast", "worktrees", "parent");
  git(repo, "worktree", "add", "-q", "-b", "codecast/parent", parent);
  const destroyed = (name: string) => {
    const wt = path.join(parent, ".codecast", "worktrees", name);
    fs.mkdirSync(wt, { recursive: true });
    return moveToTrash(wt);
  };
  const old = destroyed("a");
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  const fresh = destroyed("b");
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [parent], log: () => {} });
  expect(r).toEqual({ released: [old], kept: [{ path: fresh, reason: "destroyed under 5 min ago" }] });
  expect([fs.existsSync(old), fs.existsSync(fresh), fs.existsSync(parent)]).toEqual([false, true, true]);
});

test("trash under a parent outside .codecast/worktrees goes when the main checkout has no worktrees folder", async () => {
  const { work, repo } = world();
  const parent = path.join(repo, ".conductor", "p");
  git(repo, "worktree", "add", "-q", "-b", "p", parent);
  const wt = path.join(parent, ".codecast", "worktrees", "a");
  fs.mkdirSync(wt, { recursive: true });
  const old = moveToTrash(wt);
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  expect(fs.existsSync(path.join(repo, ".codecast"))).toBe(false);
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [], log: () => {} });
  expect(r).toEqual({ released: [old], kept: [] });
  expect([fs.existsSync(old), fs.existsSync(parent)]).toEqual([false, true]);
});

test("a repository with a linked worktree beside it in the work folder has each tree and trash reported once", async () => {
  const { work, repo } = world();
  const side = path.join(work, "repo-side");
  git(repo, "worktree", "add", "-q", "-b", "side", side);
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  // Clean and on origin: this pass releases it, into the root both checkouts reach.
  const done = path.join(repo, ".codecast", "worktrees", "done");
  git(repo, "worktree", "add", "-q", "-b", "codecast/done", done);
  const fresh = [repo, side].map((checkout) => {
    const wt = path.join(checkout, ".codecast", "worktrees", "gone");
    fs.mkdirSync(wt, { recursive: true });
    return moveToTrash(wt);
  });
  const PATH = process.env.PATH;
  // No delete tool that works: the released tree's trash is still there when the trash is swept.
  const bin = path.join(work, "bin");
  fs.mkdirSync(bin);
  for (const tool of ["ionice", "taskpolicy"]) fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const r = await sweepHostDisk({ workDir: work, inUsePaths: [], processCwds: async () => [], processArgs: async () => [], log: () => {} });
    expect(r.released).toEqual([done]);
    expect(r.kept.map((k) => k.path).sort()).toEqual([...fresh].sort());
  } finally {
    process.env.PATH = PATH;
  }
});

test("a clean workspace a live session acquired, or a process works in, stays; once both are gone it goes (jx7cs6z:998, 2026-12-10)", async () => {
  const { work } = world();
  const repo = path.join(work, "app");
  execFileSync("git", ["clone", "-q", path.join(work, "repo"), repo]);
  const { acquireWorkspace } = await import("./workspace/lifecycle.js");
  const { recordWorkspaceSession } = await import("./workspace/contract.js");
  const mk = async (name: string, session: string) => {
    const ws = (await acquireWorkspace(repo, name, { branch: `codecast/${name}`, skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace;
    recordWorkspaceSession(repo, name, session);
    return ws.path;
  };
  // The session that acquired it sits in the main checkout and runs replays from inside the worktree.
  const acquired = await mk("guest-reply-base", "live-session");
  const busy = await mk("guest-reply-edit", "ended-session");
  const done = await mk("finished", "ended-session");
  const r = await sweepHostDisk({
    workDir: work, inUsePaths: [repo], liveSessionIds: new Set(["live-session"]),
    processCwds: async () => [path.join(busy, "outreach")], log: () => {},
  });
  expect(Object.fromEntries(r.kept.filter((k) => !path.basename(k.path).startsWith("_trash")).map((k) => [path.basename(k.path), k.reason]))).toEqual({
    "guest-reply-base": "a live session acquired it", "guest-reply-edit": "a running process sits in it",
  });
  expect(r.released).toEqual([done]);
  expect([fs.existsSync(acquired), fs.existsSync(busy), fs.existsSync(done)]).toEqual([true, true, false]);
}, 60_000);

test("a work folder reached through a symlink: a tree a session, a process or a command line uses under its real name stays", async () => {
  const { work, repo } = world();
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const link = `${work}-link`;
  fs.symlinkSync(work, link);
  const tree = path.join(repo, ".codecast", "worktrees", "a");
  const listed = path.join(link, "repo", ".codecast", "worktrees", "a");
  git(repo, "worktree", "add", "-q", "-b", "codecast/a", tree);
  const sweep = (use: { session?: string[]; cwds?: string[]; args?: string[] } = {}) =>
    sweepHostDisk({ workDir: link, inUsePaths: use.session ?? [], processCwds: async () => use.cwds ?? [], processArgs: async () => use.args ?? [], log: () => {} });
  expect(await sweep({ session: [path.join(tree, "packages")] })).toEqual({ released: [], kept: [] });
  expect(await sweep({ cwds: [tree] })).toEqual({ released: [], kept: [{ path: listed, reason: "a running process sits in it" }] });
  expect(await sweep({ args: [`bun ${tree}/line.ts`] })).toEqual({ released: [], kept: [{ path: listed, reason: "a running process names a path in it" }] });
  expect(fs.existsSync(tree)).toBe(true);
  expect((await sweep()).released).toEqual([listed]);
});

test("a deploy target's kept tree stays while no deploy runs in it, so the next send needs no checkout and install", async () => {
  const { work } = world();
  const repo = path.join(work, "app");
  execFileSync("git", ["clone", "-q", path.join(work, "repo"), repo]);
  const { acquireWorkspace } = await import("./workspace/lifecycle.js");
  const purpose = { kind: "deploy-tree" as const, pid: 1, started_at: 0 };
  const tree = (await acquireWorkspace(repo, "deploy-production", { branch: "codecast/deploy-production", purpose, skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace.path;
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [repo], liveSessionIds: new Set(), processCwds: async () => [], log: () => {} });
  expect(r.kept.map((k) => [path.basename(k.path), k.reason])).toContainEqual(["deploy-production", "a deploy target's kept tree"]);
  expect(r.released).toEqual([]);
  expect(fs.existsSync(tree)).toBe(true);
}, 60_000);

test("a clean tree a process names on its command line stays, though no process sits in it: Union's Land runs line.ts from a tree of main (ct-113015, 2026-12-16)", async () => {
  const { work } = world();
  const repo = path.join(work, "app");
  execFileSync("git", ["clone", "-q", path.join(work, "repo"), repo]);
  const tree = (name: string) => {
    const wt = path.join(repo, ".codecast", "worktrees", name);
    git(repo, "worktree", "add", "-q", "--detach", wt);
    return wt;
  };
  const pinned = tree("line-main-aaaa");
  // Its path is the start of the named one, and nothing runs from it.
  const prefix = tree("line-main-aa");
  // Only the tmux server that a session started there names it.
  const started = tree("session-tree");
  const notTrash = (k: { path: string }) => !path.basename(k.path).startsWith(TRASH_PREFIX);
  const r = await sweepHostDisk({
    workDir: work, inUsePaths: [], log: () => {},
    processCwds: async () => [path.join(work, "change-worktree")],
    processArgs: async () => [
      `bun ${pinned}/server/scripts/line.ts push --dir /tmp/run`,
      `/usr/bin/tmux new-session -d -x 220 -y 50 -s cc-resume-1 -c ${started}`,
    ],
  });
  expect(r.kept.filter(notTrash)).toEqual([{ path: pinned, reason: "a running process names a path in it" }]);
  expect(r.released.sort()).toEqual([prefix, started].sort());
  // Command lines it cannot read take nothing away on that ground.
  const blind = await sweepHostDisk({ workDir: work, inUsePaths: [], log: () => {}, processCwds: async () => [], processArgs: async () => null });
  expect(blind.kept.filter(notTrash)).toEqual([{ path: pinned, reason: "could not read which processes name it" }]);
  expect(fs.readFileSync(path.join(pinned, "a.txt"), "utf-8")).toBe("a\n");
});

test("a directory under .codecast/worktrees that is not a worktree is left alone, beside a main checkout that is clean and level with origin", async () => {
  const { work } = world();
  const repo = path.join(work, "app");
  execFileSync("git", ["clone", "-q", path.join(work, "repo"), repo]);
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".codecast/\n");
  // Union's pinned main trees keep their last-use markers in one.
  const markers = path.join(repo, ".codecast", "worktrees", ".line-main-used");
  fs.mkdirSync(markers, { recursive: true });
  fs.writeFileSync(path.join(markers, "line-main-aaaa"), "");
  const r = await sweepHostDisk({ workDir: work, inUsePaths: [], log: () => {}, processCwds: async () => [], processArgs: async () => [] });
  expect(r.released).toEqual([]);
  expect(fs.existsSync(path.join(markers, "line-main-aaaa"))).toBe(true);
});
