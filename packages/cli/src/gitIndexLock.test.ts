import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "./proc.js";
import { defaultExec } from "./lineMerge.js";
import { git } from "./wipSnapshot.js";
import { STALE_INDEX_LOCK_MS, lockHeld } from "./gitIndexLock.js";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

let root: string;
let tree: string; // a linked worktree, as a change run's is: its lock lives under the main repo's .git/worktrees/
let lock: string;
let errors: string[];
let errSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "index-lock-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  sh(repo, "add", "a.txt");
  sh(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "a");
  tree = path.join(root, "change-ct-1");
  sh(repo, "worktree", "add", "-q", "--detach", tree, "HEAD");
  lock = path.resolve(tree, sh(tree, "rev-parse", "--git-path", "index.lock"));
  expect(lock).toContain(path.join(".git", "worktrees", "change-ct-1", "index.lock"));
  fs.writeFileSync(path.join(tree, "a.txt"), "dirty\n");
  errors = [];
  errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a.join(" ")); });
});

afterEach(() => {
  errSpy.mockRestore();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A 0-byte lock, as a git killed mid-write leaves, last touched `ageMs` ago. */
function leaveLock(ageMs: number) {
  fs.writeFileSync(lock, "");
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(lock, at, at);
}

describe("stale index.lock in a run worktree", () => {
  test("an old lock nobody holds is removed, said once, and the reset runs again (async runner)", async () => {
    leaveLock(STALE_INDEX_LOCK_MS + 60_000);
    await git(tree, ["reset", "--quiet", "--hard", "HEAD"]);
    expect(fs.readFileSync(path.join(tree, "a.txt"), "utf-8")).toBe("one\n");
    expect(fs.existsSync(lock)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`Removed stale git lock ${lock}`);
    expect(errors[0]).toMatch(/\(1[89]\ds old, no process had it open\)/);
  });

  test("the stations' sync runner recovers the same way", () => {
    leaveLock(STALE_INDEX_LOCK_MS + 60_000);
    const r = defaultExec("git", ["reset", "-q", "--hard", "HEAD"], tree);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(tree, "a.txt"), "utf-8")).toBe("one\n");
    expect(fs.existsSync(lock)).toBe(false);
    expect(errors.filter((e) => e.includes("Removed stale git lock"))).toHaveLength(1);
  });

  test("a fresh lock is left alone and the reset fails as before", async () => {
    leaveLock(30_000);
    await expect(git(tree, ["reset", "--quiet", "--hard", "HEAD"])).rejects.toThrow(/index\.lock': File exists/);
    const r = defaultExec("git", ["reset", "-q", "--hard", "HEAD"], tree);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("File exists");
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(path.join(tree, "a.txt"), "utf-8")).toBe("dirty\n");
    expect(errors).toHaveLength(0);
  });

  test.if(process.platform === "linux" || process.platform === "darwin")("an old lock a process still has open is left alone", async () => {
    leaveLock(STALE_INDEX_LOCK_MS + 60_000);
    const fd = fs.openSync(lock, "r");
    try {
      expect(lockHeld(lock)).toBe(true);
      await expect(git(tree, ["reset", "--quiet", "--hard", "HEAD"])).rejects.toThrow(/File exists/);
      expect(fs.existsSync(lock)).toBe(true);
      expect(errors).toHaveLength(0);
    } finally {
      fs.closeSync(fd);
    }
    expect(lockHeld(lock)).toBe(false);
  });

  test("a failure that is not the worktree's index lock is not retried", () => {
    const r = defaultExec("git", ["checkout", "-q", "no-such-ref"], tree);
    expect(r.status).not.toBe(0);
    expect(errors).toHaveLength(0);
  });
});
