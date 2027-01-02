import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { readState } from "./contract.js";
import { DISK_FULL_EXIT, DiskFullError, diskProbe, type DiskSpace } from "../diskFull.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import { treeWithRetries } from "../workflow/mergeScratch.js";
import { landPlace } from "../workflow/landPlace.js";

// A disk short of room takes no new worktree (ct-116849): offload-2 went from 86% to 100% full in under four hours of
// new worktrees on Dec 22, down to 41 MB free, and lost the daemon's own writes.

const MB = 1024 ** 2;
const GB = 1024 ** 3;
// offload-2's 290 GB disk with `free` bytes left; its floor is 14.5 GB (5%, under the 15 GB cap).
const disk = (free: number): DiskSpace => ({ free, size: 290 * GB });
const REFUSAL = `no new worktree on ${os.hostname()}: disk 100% full, 41 MB free; new work waits for 14.5 GB free. Free space`;

let repoRoot: string;
let codecastDir: string | undefined;
const realDisk = diskProbe.read;

beforeEach(() => {
  repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-disk-full-")));
  codecastDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
  execSync("git init -q -b main", { cwd: repoRoot });
  execSync("git config user.email t@t.t && git config user.name t", { cwd: repoRoot });
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "host-state/\n");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  execSync("git add . && git commit -q -m init", { cwd: repoRoot });
});

afterEach(() => {
  diskProbe.read = realDisk;
  try { execSync("git worktree prune", { cwd: repoRoot, stdio: "ignore" }); } catch {}
  fs.rmSync(repoRoot, { recursive: true, force: true });
  if (codecastDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = codecastDir;
});

const madeNothing = (name: string) => {
  expect(readState(repoRoot, name)).toBeNull();
  expect(fs.existsSync(path.join(repoRoot, ".codecast/worktrees", name))).toBe(false);
  expect(execSync(`git branch --list codecast/${name}`, { cwd: repoRoot, encoding: "utf-8" }).trim()).toBe("");
};

describe("a new worktree on a disk short of room", () => {
  test("at 41 MB free it is refused, saying what is free and what it waits for, and nothing is made", async () => {
    diskProbe.read = () => disk(41 * MB);
    const err = await acquireWorkspace(repoRoot, "feat").catch((e) => e);
    expect(err).toBeInstanceOf(DiskFullError);
    expect(err.message).toStartWith(REFUSAL);
    madeNothing("feat");
    // Nor from a start point, as Local CI's scratch tree and a deploy's tree are made.
    await expect(acquireWorkspace(repoRoot, "scratch", { branch: "codecast/scratch", startPoint: "HEAD", noPorts: true })).rejects.toBeInstanceOf(DiskFullError);
    madeNothing("scratch");
  });

  test("just above the floor, or with free space that cannot be read, it is made", async () => {
    diskProbe.read = () => disk(14.5 * GB + MB);
    expect((await acquireWorkspace(repoRoot, "above", { skipPool: true })).workspace.state).toBe("ready");
    // A failed statfs says nothing about the disk: refusing on it would stop every new tree with nothing that could
    // lift the hold, and a disk that is in fact full still fails git's own write.
    diskProbe.read = () => null;
    expect((await acquireWorkspace(repoRoot, "unread", { skipPool: true })).workspace.state).toBe("ready");
  });

  test("a tree that is already there is attached to, and removing trees still works", async () => {
    await acquireWorkspace(repoRoot, "kept", { skipPool: true });
    diskProbe.read = () => disk(41 * MB);
    const again = await acquireWorkspace(repoRoot, "kept");
    expect(again.created).toBe(false);
    expect(again.workspace.state).toBe("ready");
    expect(await destroyWorkspace(repoRoot, "kept")).toBe("released");
    expect(readState(repoRoot, "kept")).toBeNull();
    expect(fs.existsSync(path.join(repoRoot, ".codecast/worktrees/kept"))).toBe(false);
  });

  test("a run already under way still gets the trees it needs to finish: Land's rebase tree and a deploy's tree", async () => {
    diskProbe.read = () => disk(41 * MB);
    const merge = await landPlace()(repoRoot, "HEAD");
    expect(fs.existsSync(path.join(merge.path, "README.md"))).toBe(true);
    await merge.release();
    const purpose = { kind: "deploy-tree" as const, pid: process.pid, started_at: Date.now() };
    const deploy = await acquireWorkspace(repoRoot, "deploy-x", { branch: "codecast/deploy-x", startPoint: "HEAD", purpose, noPorts: true, skipHooks: true, skipSetup: true, despiteDiskHold: true });
    expect(deploy.workspace.state).toBe("ready");
  });

  test("a refusal from the disk is given back on the first try, not retried for seconds", async () => {
    let tries = 0;
    const waits: number[] = [];
    const r = await treeWithRetries(async () => { tries++; throw new DiskFullError(REFUSAL); }, "to rebase in", () => {}, (ms) => { waits.push(ms); });
    expect(r).toEqual({ error: REFUSAL });
    expect(tries).toBe(1);
    expect(waits).toEqual([]);
  });

  test("the daemon's legacy fallback refuses too, so a refusal is never retried around", async () => {
    diskProbe.read = () => disk(41 * MB);
    const r = await createWorktreeLegacy(repoRoot, "legacy", () => {});
    expect("error" in r && r.error).toStartWith(REFUSAL);
    madeNothing("legacy");
  });

  test(`cast ws acquire exits ${DISK_FULL_EXIT} on it, which Local CI reads as no room rather than a failed tree`, () => {
    const preload = path.join(repoRoot, "host-state", "full.ts");
    fs.mkdirSync(path.dirname(preload), { recursive: true });
    fs.writeFileSync(preload, `import { diskProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../diskFull.ts"))};\ndiskProbe.read = () => ({ free: ${41 * MB}, size: ${290 * GB} });\n`);
    const r = spawnSync("bun", ["--preload", preload, path.resolve(import.meta.dir, "../index.ts"), "ws", "acquire", "localci-x", "--branch", "codecast/localci-x", "--no-ports"], { cwd: repoRoot, encoding: "utf-8", env: process.env, timeout: 90_000 });
    expect(r.stderr).toContain(`acquire failed: ${REFUSAL}`);
    expect(r.status).toBe(DISK_FULL_EXIT);
    madeNothing("localci-x");
  }, 120_000);
});
