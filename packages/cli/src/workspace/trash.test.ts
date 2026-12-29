import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "../proc.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { SWEEPING_PREFIX, WORKTREES_DIR, SWEEP_LOCK_MAX_MS, SWEEP_RETRY_MS, TRASH_GRACE_MS, sweepLockPath, deleteInBackground, formerPathOf, lowPriorityRemove, moveToTrash, removeAtLowPriority, sweepTrashAtLowPriority, sweepTrashDetached } from "./trash.js";

let dir: string;
let lockDir: string;
const presetLockDir = process.env.CODECAST_TRASH_SWEEP_LOCK_DIR; // the test run's own (test-helpers/trashSweepLock.ts)
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-trash-"));
  lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-trash-lock-"));
  process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = lockDir;
});
afterEach(() => {
  if (presetLockDir === undefined) delete process.env.CODECAST_TRASH_SWEEP_LOCK_DIR;
  else process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = presetLockDir;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(lockDir, { recursive: true, force: true });
});

function makeTree(name: string): string {
  const tree = path.join(dir, name);
  fs.mkdirSync(path.join(tree, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(tree, "work.txt"), name);
  return tree;
}

test("a trashed worktree leaves its path at once and keeps its contents", () => {
  const tree = makeTree("alpha");
  const trashed = moveToTrash(tree);

  expect(fs.existsSync(tree)).toBe(false);
  expect(path.dirname(trashed)).toBe(dir);
  expect(path.basename(trashed).startsWith("_trash-")).toBe(true);
  expect(fs.readFileSync(path.join(trashed, "work.txt"), "utf8")).toBe("alpha");
  expect(fs.existsSync(path.join(trashed, "node_modules", "pkg"))).toBe(true);
});

test("two destroys in a row do not collide", () => {
  const first = moveToTrash(makeTree("alpha"));
  const second = moveToTrash(makeTree("beta"));
  expect(first).not.toBe(second);
  expect(fs.readdirSync(dir).sort()).toEqual([path.basename(first), path.basename(second)].sort());
});

test("the sweep deletes trash past the grace period and nothing else", async () => {
  const recent = moveToTrash(makeTree("alpha"));
  const old = moveToTrash(makeTree("beta"));
  // A live worktree is never swept, however old its own mtime is.
  const live = makeTree("keep-me-i-am-a-worktree");
  const ancient = new Date(Date.now() - 30 * 24 * 60 * 60_000);
  fs.utimesSync(live, ancient, ancient);

  const plainRm = (_f: string, args: string[]) => {
    for (const p of args.slice(args.indexOf("--") + 1)) fs.rmSync(p, { recursive: true, force: true });
  };
  expect(sweepTrashDetached(dir, plainRm)).toEqual([]);

  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  expect(sweepTrashDetached(dir, plainRm)).toHaveLength(1);

  expect(fs.existsSync(old)).toBe(false);
  expect(fs.readdirSync(dir).filter((n) => n.startsWith("_trash-"))).toEqual([path.basename(recent)]);
  expect(fs.existsSync(recent)).toBe(true);
  expect(fs.existsSync(path.join(live, "work.txt"))).toBe(true);
});

test("the sweep is quiet about a directory that does not exist", async () => {
  expect(sweepTrashDetached(path.join(dir, "nope"), () => { throw new Error("nothing to spawn"); })).toEqual([]);
});

test("the low priority sweep removes due trash in one process at idle IO priority", async () => {
  const old = moveToTrash(makeTree("alpha"));
  const recent = moveToTrash(makeTree("beta"));
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  const calls: string[][] = [];
  const r = await sweepTrashAtLowPriority(dir, async (file, args) => {
    calls.push([file, ...args]);
    fs.rmSync(old, { recursive: true, force: true });
  });
  expect(calls).toEqual([[...lowPriorityRemove([old]).flat()]]);
  expect(r).toEqual({ swept: [old], young: [recent], waiting: [], held: [] });
  expect(lowPriorityRemove(["/t"], "linux")).toEqual(["ionice", ["-c3", "-t", "rm", "-rf", "--", "/t"]]);
  expect(lowPriorityRemove(["/t"], "darwin")).toEqual(["taskpolicy", ["-b", "rm", "-rf", "--", "/t"]]);
});

test("without the priority tool the sweep still deletes due trash", async () => {
  const old = moveToTrash(makeTree("alpha"));
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  const missing = Object.assign(new Error("spawn ionice ENOENT"), { code: "ENOENT" });
  expect(await sweepTrashAtLowPriority(dir, async () => { throw missing; })).toEqual({ swept: [old], young: [], waiting: [], held: [] });
  expect(fs.existsSync(old)).toBe(false);
});

const age = (p: string, ms: number) => {
  const past = new Date(Date.now() - ms);
  fs.utimesSync(p, past, past);
};

test("a detached sweep claims due trash, hands it to one low-priority rm and returns without deleting", () => {
  const old = moveToTrash(makeTree("old"));
  age(old, TRASH_GRACE_MS + 60_000);
  const young = moveToTrash(makeTree("young"));
  const calls: [string, string[]][] = [];

  const claimed = sweepTrashDetached(dir, (file, args) => calls.push([file, args]));

  expect(claimed).toHaveLength(1);
  expect(path.basename(claimed[0]).startsWith(SWEEPING_PREFIX)).toBe(true);
  expect(fs.existsSync(old)).toBe(false);
  // The caller does not wait on the bytes: the claimed tree is still on disk for the rm.
  expect(fs.readFileSync(path.join(claimed[0], "work.txt"), "utf8")).toBe("old");
  expect(fs.existsSync(young)).toBe(true);
  expect(calls).toEqual([lowPriorityRemove(claimed)]);
});

test("a claim whose rm is still running is left alone; one older than the retry window is taken again", () => {
  const old = moveToTrash(makeTree("old"));
  age(old, TRASH_GRACE_MS + 60_000);
  const [claim] = sweepTrashDetached(dir, () => {});
  const calls: string[][] = [];

  expect(sweepTrashDetached(dir, (_f, args) => calls.push(args))).toEqual([]);
  expect(calls).toEqual([]);

  age(claim, SWEEP_RETRY_MS + 60_000);
  const again = sweepTrashDetached(dir, (_f, args) => calls.push(args));
  expect(again).toHaveLength(1);
  expect(fs.existsSync(claim)).toBe(false);
  expect(calls).toHaveLength(1);
});

test("a detached sweep with nothing due spawns nothing", () => {
  moveToTrash(makeTree("young"));
  let spawned = false;
  expect(sweepTrashDetached(dir, () => { spawned = true; })).toEqual([]);
  expect(sweepTrashDetached(path.join(dir, "nope"), () => { spawned = true; })).toEqual([]);
  expect(spawned).toBe(false);
});

test("without the priority tool the detached sweep still deletes the claimed trash", async () => {
  const old = moveToTrash(makeTree("old"));
  age(old, TRASH_GRACE_MS + 60_000);
  // The real spawn path, pointed at a binary that does not exist: its ENOENT arrives as an error event.
  const missing = (_f: string, args: string[], onMissing: () => void) => {
    const child = spawn("codecast-no-such-priority-tool", args, { detached: true, stdio: "ignore" });
    child.on("error", (err) => (err as NodeJS.ErrnoException).code === "ENOENT" && onMissing());
    child.unref();
  };
  const [claim] = sweepTrashDetached(dir, missing);
  await pollUntil(() => !fs.existsSync(claim), "the in-process fallback deletes the claim");

  const thrown = moveToTrash(makeTree("thrown"));
  age(thrown, TRASH_GRACE_MS + 60_000);
  const [claim2] = sweepTrashDetached(dir, () => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }); });
  await pollUntil(() => !fs.existsSync(claim2), "a spawn that throws ENOENT falls back too");
});

test("the host sweep uses the platform's priority tool, and a failure other than a missing tool leaves the tree to the next sweep", async () => {
  const old = moveToTrash(makeTree("alpha"));
  age(old, TRASH_GRACE_MS + 60_000);
  for (const [platform, tool] of [["linux", "ionice"], ["darwin", "taskpolicy"]] as const) {
    const calls: string[][] = [];
    expect(await sweepTrashAtLowPriority(dir, async (file, args) => { calls.push([file, ...args]); }, platform)).toEqual({ swept: [], young: [], waiting: [], held: [] });
    expect(calls).toEqual([[tool, ...lowPriorityRemove([old], platform)[1]]]);
  }
  // Deleting it here instead would run at full priority, which is what the tool is for.
  expect((await sweepTrashAtLowPriority(dir, async () => { throw Object.assign(new Error("exit 1"), { code: 1 }); })).swept).toEqual([]);
  expect(fs.existsSync(old)).toBe(true);
});

// The machine may keep a background-priority rm waiting while it is busy, for longer than a test's default 5 s.
test("the real low priority command deletes a tree on this machine", async () => {
  const tree = makeTree("alpha");
  await removeAtLowPriority([tree]);
  expect(fs.existsSync(tree)).toBe(false);
}, 60_000);

test("a background delete hands one tree to the platform's priority tool, and deletes it in this process when the tool is missing", async () => {
  for (const [platform, tool] of [["linux", "ionice"], ["darwin", "taskpolicy"]] as const) {
    const calls: string[][] = [];
    deleteInBackground("/x/_trash-1", "/x", (file, args) => { calls.push([file, ...args]); }, platform);
    expect(calls).toEqual([[tool, ...lowPriorityRemove(["/x/_trash-1"], platform)[1]]]);
  }
  const trashed = moveToTrash(makeTree("alpha"));
  deleteInBackground(trashed, dir, (_f, _a, onMissing) => onMissing());
  await pollUntil(() => !fs.existsSync(trashed), "the in-process fallback deletes the tree");
});

const holderPid = (lock: string) => JSON.parse(fs.readFileSync(lock, "utf8")).pid;

/** A pid that is certainly not running: a child that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn("true", [], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid!;
}

test("while one delete runs, another sweep on the same filesystem claims nothing and starts no rm", async () => {
  age(moveToTrash(makeTree("first")), TRASH_GRACE_MS + 60_000);
  const spawned: string[][] = [];
  // The first sweep's rm is "still running": it reports this test process's pid, which is alive.
  expect(sweepTrashDetached(dir, (_f, args) => { spawned.push(args); return process.pid; })).toHaveLength(1);
  expect(holderPid(sweepLockPath(dir)!)).toBe(process.pid);

  const second = moveToTrash(makeTree("second"));
  age(second, TRASH_GRACE_MS + 60_000);
  for (const claim of fs.readdirSync(dir).filter((n) => n.startsWith(SWEEPING_PREFIX))) age(path.join(dir, claim), SWEEP_RETRY_MS + 60_000);
  expect(sweepTrashDetached(dir, (_f, args) => { spawned.push(args); return 1; })).toEqual([]);
  expect(await sweepTrashAtLowPriority(dir, async (_f, args) => { spawned.push(args); })).toEqual({ swept: [], young: [], waiting: expect.arrayContaining([second]), held: [] });
  expect(spawned).toHaveLength(1);
  expect(fs.existsSync(second)).toBe(true);
});

test("a sweep takes over the lock of a delete that has ended, and of one stuck past the cap", async () => {
  const lock = sweepLockPath(dir)!;
  fs.writeFileSync(lock, JSON.stringify({ pid: await deadPid(), at: Date.now() }));
  age(moveToTrash(makeTree("a")), TRASH_GRACE_MS + 60_000);
  expect(sweepTrashDetached(dir, () => 4242)).toHaveLength(1);
  expect(holderPid(lock)).toBe(4242);

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - SWEEP_LOCK_MAX_MS - 60_000 }));
  age(moveToTrash(makeTree("b")), TRASH_GRACE_MS + 60_000);
  expect(sweepTrashDetached(dir, () => 4343)).toHaveLength(1);
});

test("a sweep with nothing left running hands the lock back", async () => {
  age(moveToTrash(makeTree("a")), TRASH_GRACE_MS + 60_000);
  expect(sweepTrashDetached(dir, () => undefined)).toHaveLength(1);
  expect(fs.existsSync(sweepLockPath(dir)!)).toBe(false);
  expect(sweepTrashDetached(dir, () => 1)).toEqual([]);
  expect(fs.existsSync(sweepLockPath(dir)!)).toBe(false);
  age(moveToTrash(makeTree("b")), TRASH_GRACE_MS + 60_000);
  expect((await sweepTrashAtLowPriority(dir, async (_f, args) => { for (const p of args.slice(args.indexOf("--") + 1)) fs.rmSync(p, { recursive: true, force: true }); })).swept).toHaveLength(1);
  expect(fs.existsSync(sweepLockPath(dir)!)).toBe(false);
});

test("a tree trashed while another delete runs is left where a sweep looks, or deleted at once where none would", () => {
  const root = path.join(dir, WORKTREES_DIR);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(sweepLockPath(dir)!, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const spawned: string[] = [];
  const run = (_f: string, args: string[]) => { spawned.push(args.at(-1)!); };
  const trashAt = (parent: string) => {
    fs.mkdirSync(path.join(parent, "tree"), { recursive: true });
    return moveToTrash(path.join(parent, "tree"));
  };

  const inRoot = trashAt(root);
  deleteInBackground(inRoot, dir, run);
  const beside = trashAt(path.join(dir, ".claude", "worktrees"));
  deleteInBackground(beside, dir, run);
  expect(spawned).toEqual([]);
  expect(fs.existsSync(beside)).toBe(false);
  // The one moved here says where it stood.
  expect(fs.readdirSync(root).filter((n) => n !== path.basename(inRoot))).toHaveLength(1);
  expect(fs.readdirSync(root).map((n) => formerPathOf(path.join(root, n)))).toContain(path.join(dir, ".claude", "worktrees", "tree"));
  expect(fs.existsSync(inRoot)).toBe(true);

  const noRoot = path.join(dir, "plain-repo");
  const lone = trashAt(path.join(noRoot, "trees"));
  deleteInBackground(lone, noRoot, run);
  expect(spawned).toEqual([lone]);
  expect(fs.existsSync(path.join(noRoot, ".codecast"))).toBe(false);
});
