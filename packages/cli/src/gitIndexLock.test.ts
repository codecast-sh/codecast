import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childDone, spawn, spawnSync } from "./proc.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { defaultExec } from "./lineMerge.js";
import { git } from "./wipSnapshot.js";
import { STALE_INDEX_LOCK_MS, lockInUse } from "./gitIndexLock.js";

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
    expect(errors[0]).toMatch(/\(1[89]\ds old, no process had it open and no git was working there\)/);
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
      expect(lockInUse(lock, [tree])).toBe(true);
      await expect(git(tree, ["reset", "--quiet", "--hard", "HEAD"])).rejects.toThrow(/File exists/);
      expect(fs.existsSync(lock)).toBe(true);
      expect(errors).toHaveLength(0);
    } finally {
      fs.closeSync(fd);
    }
    expect(lockInUse(lock, [tree])).toBe(false);
  });

  // git commit closes its lock's fd before running a pre-commit hook and leaves the file: no process has it open while
  // the commit still needs it. Removing it then fails the commit with "unable to write new index file" after HEAD moved.
  test.if(process.platform === "linux" || process.platform === "darwin")("an old lock whose git commit is still running its hook is left alone", async () => {
    const release = path.join(root, "release");
    const hooks = path.join(root, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
    const commit = spawn("git", ["-C", tree, "-c", `core.hooksPath=${hooks}`, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-a", "-m", "mid-hook"], { stdio: "ignore" });
    try {
      await pollUntil(() => fs.existsSync(lock), "the commit's index.lock");
      const at = new Date(Date.now() - STALE_INDEX_LOCK_MS - 60_000);
      fs.utimesSync(lock, at, at);
      expect(lockInUse(lock, [tree, path.dirname(lock)])).toBe(true);
      const r = defaultExec("git", ["reset", "-q", "--hard", "HEAD"], tree);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("File exists");
      expect(fs.existsSync(lock)).toBe(true);
      expect(errors).toHaveLength(0);
    } finally {
      fs.writeFileSync(release, "");
    }
    expect(await childDone(commit)).toBe(0);
    expect(sh(tree, "status", "--porcelain")).toBe("");
  });

  // The kernel refuses an exiting or unreaped process's fd list with EACCES, as if it were another user's. Any such git
  // on the machine once read as "can't tell" and kept every stale lock in place.
  test.if(process.platform === "linux")("a dead git its parent has not reaped does not keep a stale lock", async () => {
    const pidFile = path.join(root, "zombie.pid");
    // The shell becomes sleep, which never waits for the git it inherited.
    const parent = spawn("sh", ["-c", `git --version >/dev/null & echo $! > '${pidFile}'; exec sleep 60`], { stdio: "ignore" });
    try {
      await pollUntil(() => {
        try { return /\(git\) Z /.test(fs.readFileSync(`/proc/${fs.readFileSync(pidFile, "utf-8").trim()}/stat`, "utf-8")); } catch { return false; }
      }, "the zombie git");
      leaveLock(STALE_INDEX_LOCK_MS + 60_000);
      expect(lockInUse(lock, [tree, path.dirname(lock)])).toBe(false);
      await git(tree, ["reset", "--quiet", "--hard", "HEAD"]);
      expect(fs.existsSync(lock)).toBe(false);
      expect(errors).toHaveLength(1);
    } finally {
      parent.kill("SIGKILL");
      await childDone(parent);
    }
  });

  test("a failure that is not the worktree's index lock is not retried", () => {
    const r = defaultExec("git", ["checkout", "-q", "no-such-ref"], tree);
    expect(r.status).not.toBe(0);
    expect(errors).toHaveLength(0);
  });
});
