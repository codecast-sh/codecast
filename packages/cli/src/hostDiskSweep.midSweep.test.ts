// A sweep over 80 trees takes minutes, and sessions start meanwhile. Who is live was read once as it began, so a
// session that started in the middle lost its clean new worktree 37 seconds after it was made (jx7f43r, 2026-12-21).
import { expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { LANDED_REF } from "./remote/session-move.js";
import { readState } from "./workspace/contract.js";
import { acquireWorkspace } from "./workspace/lifecycle.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function world() {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mid-sweep-")));
  const origin = path.join(work, "origin-src");
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(origin, "a.txt"), "a\n");
  git(origin, "add", "-A");
  git(origin, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  const repo = (name: string) => {
    execFileSync("git", ["clone", "-q", origin, path.join(work, name)]);
    return path.join(work, name);
  };
  return { work, repo };
}
const acquire = async (repo: string, name: string) =>
  (await acquireWorkspace(repo, name, { branch: `codecast/${name}`, skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace.path;
const kept = (r: { kept: Array<{ path: string; reason: string }> }) =>
  Object.fromEntries(r.kept.filter((k) => !path.basename(k.path).startsWith("_trash")).map((k) => [path.basename(k.path), k.reason]));

test("a session that starts in a clean tree while the sweep reads it keeps the tree, by its process or by the roster", async () => {
  const { work, repo } = world();
  const app = repo("app");
  const [byProcess, byRoster, unused] = [await acquire(app, "by-process"), await acquire(app, "by-roster"), await acquire(app, "unused")];
  const cwds: string[] = [];
  const live: string[] = [];
  const r = await sweepHostDisk({
    workDir: work, inUsePaths: [], liveSessionIds: new Set(), log: () => {},
    processCwds: async () => [...cwds], processArgs: async () => [],
    readLive: async () => ({ inUsePaths: live, liveSessionIds: new Set<string>() }),
    // Asked of each tree after the reads the sweep began with.
    runTreesInUse: async () => { cwds.push(byProcess); live.push(byRoster); return new Set<string>(); },
  });
  expect(kept(r)).toEqual({ "by-process": "a running process sits in it", "by-roster": "a live session sits in it" });
  expect(r.released).toEqual([unused]);
  expect([byProcess, byRoster, unused].map((p) => fs.existsSync(p))).toEqual([true, true, false]);
}, 60_000);

test("a tree made while the sweep runs stays, before any session sits in it", async () => {
  const { work, repo } = world();
  // The second checkout sits outside the work folder, whose order is the filesystem's: `checkouts` are swept last.
  const [first, second] = [repo("app-1"), repo("elsewhere/app-2")];
  await acquire(first, "old");
  let made: string | null = null;
  const r = await sweepHostDisk({
    workDir: work, checkouts: [second], inUsePaths: [], liveSessionIds: new Set(), log: () => {},
    processCwds: async () => { made ??= await acquire(second, "session-new"); return []; }, processArgs: async () => [],
  });
  expect(kept(r)).toEqual({ "session-new": "set up or changed since the sweep began" });
  expect(fs.existsSync(made!)).toBe(true);
}, 60_000);

test("a tree last written in the millisecond the sweep began was not changed since: it goes", async () => {
  const { work, repo } = world();
  const app = repo("app");
  const tree = await acquire(app, "just-ended");
  setSystemTime(new Date(readState(app, "just-ended")!.updatedAt));
  try {
    const r = await sweepHostDisk({ workDir: work, inUsePaths: [], log: () => {}, processCwds: async () => [], processArgs: async () => [] });
    expect(r.released).toEqual([tree]);
  } finally {
    setSystemTime();
  }
}, 60_000);

test("a move clone a session started in mid-sweep stays, whole", async () => {
  const { work, repo } = world();
  const clone = repo("app-mv-aaaa");
  git(clone, "update-ref", LANDED_REF, "HEAD");
  const sweep = (live: string[]) => sweepHostDisk({
    workDir: work, inUsePaths: [], liveSessionIds: new Set(), log: () => {},
    processCwds: async () => [], processArgs: async () => [], readLive: async () => ({ inUsePaths: live, liveSessionIds: new Set<string>() }),
  });
  expect(kept(await sweep([clone]))).toEqual({ "app-mv-aaaa": "a live session sits in it" });
  expect(fs.existsSync(path.join(clone, "a.txt"))).toBe(true);
  expect((await sweep([])).released).toEqual([clone]);
}, 60_000);

test("a roster that cannot be read again takes no tree", async () => {
  const { work, repo } = world();
  const tree = await acquire(repo("app"), "clean");
  const r = await sweepHostDisk({
    workDir: work, inUsePaths: [], liveSessionIds: new Set(), log: () => {},
    processCwds: async () => [], processArgs: async () => [], readLive: async () => { throw new Error("offline"); },
  });
  expect(kept(r)).toEqual({ clean: "could not tell who uses it now: Error: offline" });
  expect(fs.existsSync(tree)).toBe(true);
}, 60_000);
