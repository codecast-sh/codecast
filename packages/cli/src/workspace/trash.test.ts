import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TRASH_GRACE_MS, deleteInBackground, lowPriorityRemove, moveToTrash, removeAtLowPriority, sweepTrash, sweepTrashAtLowPriority } from "./trash.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-trash-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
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

  expect(await sweepTrash(dir)).toEqual([]);

  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  expect(await sweepTrash(dir)).toEqual([old]);

  expect(fs.existsSync(old)).toBe(false);
  expect(fs.existsSync(recent)).toBe(true);
  expect(fs.existsSync(path.join(live, "work.txt"))).toBe(true);
});

test("the sweep is quiet about a directory that does not exist", async () => {
  expect(await sweepTrash(path.join(dir, "nope"))).toEqual([]);
});

test("the low priority sweep removes due trash in one process at the lowest IO and CPU priority", async () => {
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
  expect(r).toEqual({ swept: [old], young: [recent] });
  expect(lowPriorityRemove(["/t"], "linux")).toEqual(["ionice", ["-c3", "-t", "rm", "-rf", "--", "/t"]]);
  expect(lowPriorityRemove(["/t"], "darwin")).toEqual(["taskpolicy", ["-b", "rm", "-rf", "--", "/t"]]);
});

test("without the priority tool the sweep still deletes due trash", async () => {
  const old = moveToTrash(makeTree("alpha"));
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  const missing = Object.assign(new Error("spawn ionice ENOENT"), { code: "ENOENT" });
  expect(await sweepTrashAtLowPriority(dir, async () => { throw missing; })).toEqual({ swept: [old], young: [] });
  expect(fs.existsSync(old)).toBe(false);
});

test("the workspace sweep deletes through the low priority command on each platform", async () => {
  const old = moveToTrash(makeTree("alpha"));
  const past = new Date(Date.now() - TRASH_GRACE_MS - 60_000);
  fs.utimesSync(old, past, past);
  for (const [platform, tool] of [["linux", "ionice"], ["darwin", "taskpolicy"]] as const) {
    const calls: string[][] = [];
    expect(await sweepTrash(dir, async (file, args) => { calls.push([file, ...args]); }, platform)).toEqual([]);
    expect(calls).toEqual([[tool, ...lowPriorityRemove([old], platform)[1]]]);
  }
  // A failure that is not a missing tool leaves the tree to the next sweep rather than deleting it at full priority.
  expect(await sweepTrash(dir, async () => { throw Object.assign(new Error("exit 1"), { code: 1 }); })).toEqual([]);
  expect(fs.existsSync(old)).toBe(true);
  expect(await sweepTrash(dir, async () => { throw Object.assign(new Error("spawn ionice ENOENT"), { code: "ENOENT" }); })).toEqual([old]);
});

test("the real low priority command deletes a tree on this machine", async () => {
  const tree = makeTree("alpha");
  await removeAtLowPriority([tree]);
  expect(fs.existsSync(tree)).toBe(false);
});

test("a background delete starts the low priority command detached, and plain rm when the tool is missing", () => {
  for (const [platform, tool] of [["linux", "ionice"], ["darwin", "taskpolicy"]] as const) {
    const started: Array<{ argv: string[]; detached: boolean; unref: boolean }> = [];
    let failFirst: (() => void) | undefined;
    const start = (file: string, args: string[], opts: { detached: true }) => {
      const rec = { argv: [file, ...args], detached: opts.detached, unref: false };
      started.push(rec);
      return { on: (_: "error", cb: () => void) => { if (started.length === 1) failFirst = cb; }, unref: () => { rec.unref = true; } };
    };
    deleteInBackground("/x/_trash-1", start, platform);
    expect(started).toEqual([{ argv: [tool, ...lowPriorityRemove(["/x/_trash-1"], platform)[1]], detached: true, unref: true }]);
    failFirst!();
    expect(started[1]).toEqual({ argv: ["rm", "-rf", "--", "/x/_trash-1"], detached: true, unref: true });
  }
  // A spawn that throws at once falls back the same way.
  const argv: string[][] = [];
  deleteInBackground("/x/_trash-2", (file, args) => {
    argv.push([file, ...args]);
    if (file !== "rm") throw new Error("ENOENT");
    return { on: () => {}, unref: () => {} };
  }, "linux");
  expect(argv.map((a) => a[0])).toEqual(["ionice", "rm"]);
});
