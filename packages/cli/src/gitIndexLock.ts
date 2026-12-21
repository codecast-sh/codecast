/**
 * Recover a git write from a stale `index.lock`. A git process killed mid-write (the OOM killer, a time limit, a
 * daemon restart) leaves its worktree's `index.lock` behind, and every later write there fails with "Unable to create
 * '.../index.lock': File exists" until someone removes it by hand: every Change run for one Union task failed at
 * start/Fix for six hours on a 0-byte lock nobody held (ct-115549).
 *
 * When a git command fails that way, the lock is the worktree's own (`git rev-parse --git-path index.lock`), no process
 * has it open, and it is older than STALE_INDEX_LOCK_MS, the lock is removed, one line on stderr says so, and the
 * command runs once more. Anything else (a fresh lock, one a process holds, a host where holders can't be read) fails
 * as before. The run machinery's git runners all go through here: `defaultExec` (lineMerge.ts), which the stations run
 * git through, and `git` (wipSnapshot.ts), which flowChange.ts, movedWorktree.ts and `resetAndReinstall`
 * (workspace/reinstall.ts, the reset at a change run's start and Fix) run git through.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync, whichBin } from "./proc.js";

/** A lock younger than this may belong to a git that is still starting up or between writes: left alone. */
export const STALE_INDEX_LOCK_MS = 2 * 60_000;

const LOCK_EXISTS = /Unable to create '([^']*index\.lock)': File exists/;

/** Whether git's output says a write failed on an existing index.lock. */
export function failedOnIndexLock(text: string | null | undefined): boolean {
  return !!text && LOCK_EXISTS.test(text);
}

/** Whether any process has `file` open: true, false, or null when this host can't tell (no /proc, no lsof). */
export function lockHeld(file: string): boolean | null {
  if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
    let real: string;
    try { real = fs.realpathSync(file); } catch { return false; }
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let fds: string[];
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; } // gone, or another user's process
      for (const fd of fds) {
        try { if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === real) return true; } catch { /* closed meanwhile */ }
      }
    }
    return false;
  }
  if (process.platform === "darwin") {
    const lsof = whichBin("lsof");
    if (!lsof) return null;
    // lsof exits 1 both when nothing has the file open and on its own errors; only an empty, clean answer is a no.
    const r = spawnSync(lsof, ["-t", "--", file], { encoding: "utf-8", timeout: 15_000 });
    if (r.status === 0 && r.stdout.trim()) return true;
    if (r.status === 1 && !r.stdout.trim() && !r.stderr.trim()) return false;
    return null;
  }
  return null;
}

/**
 * When `output` is git's report of a write that failed on `cwd`'s index.lock, and that lock is stale (nobody has it
 * open, older than STALE_INDEX_LOCK_MS), remove it and say so on stderr. True when it was removed and the write is
 * worth one more try.
 */
export function clearStaleIndexLock(cwd: string, output: string | null | undefined, env?: NodeJS.ProcessEnv, now = Date.now()): boolean {
  const named = output ? LOCK_EXISTS.exec(output)?.[1] : undefined;
  if (!named) return false;
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--git-path", "index.lock"], { encoding: "utf-8", timeout: 15_000, ...(env ? { env } : {}) });
  if (r.status !== 0) return false;
  const lock = path.resolve(cwd, r.stdout.trim());
  // Only the worktree's own index lock: a temporary index (GIT_INDEX_FILE) or another repository's is not ours to judge.
  if (path.resolve(cwd, named) !== lock) return false;
  let mtimeMs: number;
  try { mtimeMs = fs.statSync(lock).mtimeMs; } catch { return true; } // gone since git failed: the retry can take it
  const ageMs = now - mtimeMs;
  if (ageMs <= STALE_INDEX_LOCK_MS) return false;
  if (lockHeld(lock) !== false) return false;
  try { fs.unlinkSync(lock); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false; }
  console.error(`Removed stale git lock ${lock} (${Math.round(ageMs / 1000)}s old, no process had it open); retrying once`);
  return true;
}

/** What a failed git run printed: an Error from execFile carries git's stderr; a string is the output itself. */
function failureText(failure: unknown): string {
  if (typeof failure === "string") return failure;
  const e = failure as { stderr?: unknown; message?: unknown };
  return [typeof e?.stderr === "string" ? e.stderr : "", typeof e?.message === "string" ? e.message : String(failure)].join("\n");
}

/**
 * Whether a failed git run in `cwd` is worth one more try: its output (a string) or thrown error names the worktree's
 * index.lock, and clearStaleIndexLock removed it. For an async runner, which loads this module only when a run failed
 * (wipSnapshot.ts `git`, so the daemon's boot graph does not grow).
 */
export function retryAfterStaleIndexLock(cwd: string, failure: unknown, env?: NodeJS.ProcessEnv): boolean {
  return failure != null && clearStaleIndexLock(cwd, failureText(failure), env);
}

/**
 * Run a git command synchronously, and once more if it failed on a stale index.lock that clearStaleIndexLock removed.
 * `failure` reads a returned result's error text (null when it succeeded); a thrown error is read the same way.
 */
export function withIndexLockRecoverySync<T>(cwd: string, run: () => T, failure: (r: T) => string | null, env?: NodeJS.ProcessEnv): T {
  try {
    const r = run();
    return retryAfterStaleIndexLock(cwd, failure(r), env) ? run() : r;
  } catch (err) {
    if (retryAfterStaleIndexLock(cwd, err, env)) return run();
    throw err;
  }
}
