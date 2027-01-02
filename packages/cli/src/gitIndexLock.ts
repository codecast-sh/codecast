/**
 * Recover a git write from a stale `index.lock`. A git process killed mid-write (the OOM killer, a time limit, a
 * daemon restart) leaves its worktree's `index.lock` behind, and every later write there fails with "Unable to create
 * '.../index.lock': File exists" until someone removes it by hand: every Change run for one Union task failed at
 * start/Fix for six hours on a 0-byte lock nobody held (ct-115549).
 *
 * When a git command fails that way, the lock is the worktree's own (`git rev-parse --git-path index.lock`), no process
 * has it open, no git process is working in that worktree, and it is older than STALE_INDEX_LOCK_MS, the lock is
 * removed, one line on stderr says so, and the command runs once more. Anything else (a fresh lock, one a process
 * holds, a git still working in the worktree, a host where that can't be read) fails as before. The run machinery's git runners all go through here: `defaultExec` (lineMerge.ts), which the stations run
 * git through, and `git` (wipSnapshot.ts), which flowChange.ts, movedWorktree.ts and `resetAndReinstall`
 * (workspace/reinstall.ts, the reset at a change run's start and Fix) run git through.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync, whichBin } from "./proc.js";

/** A lock younger than this may belong to a git that is still starting up or between writes: left alone. */
export const STALE_INDEX_LOCK_MS = 2 * 60_000;

const LOCK_EXISTS = /Unable to create '([^']*index\.lock)': File exists/;

const within = (p: string, dirs: string[]) => dirs.some((d) => p === d || p.startsWith(d + path.sep));
const realOr = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };

/**
 * Whether a process is gone or on its way out (PF_EXITING in /proc/<pid>/stat, which a zombie keeps). Its code has
 * stopped, so it works on no lock, yet the kernel refuses its fd list with EACCES as if it were another user's.
 */
function exiting(pid: string): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    // After "(comm) ": state, ppid, pgrp, session, tty, tpgid, flags.
    return (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[6]) & 0x4) !== 0;
  } catch (err) {
    return ["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "");
  }
}

/**
 * Whether `lock` is in use: a process has it open, or a git process is working in one of `dirs` (the worktree and its
 * git dir). The second matters because git does not keep its lock open the whole time it needs it: `git commit` closes
 * the fd before running a pre-commit hook and leaves the file, and removing it then fails that commit with "unable to
 * write new index file" after HEAD has moved. True, false, or null when this host can't tell (no /proc and no lsof, or
 * a git process whose cwd or fds can't be read).
 */
export function lockInUse(lock: string, dirs: string[]): boolean | null {
  const real = realOr(lock);
  const places = dirs.map(realOr);
  if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
    let unreadableGit = false;
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let comm: string;
      try { comm = fs.readFileSync(`/proc/${pid}/comm`, "utf-8").trim(); } catch { continue; } // gone
      const isGit = comm === "git" || comm.startsWith("git-");
      if (isGit) {
        try { if (within(fs.readlinkSync(`/proc/${pid}/cwd`), places)) return true; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !exiting(pid)) unreadableGit = true; }
      }
      let fds: string[];
      // Another user's process can't be read. Only a git one could be working on this lock, and then we can't tell.
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch (err) { if (isGit && (err as NodeJS.ErrnoException).code !== "ENOENT" && !exiting(pid)) unreadableGit = true; continue; }
      for (const fd of fds) {
        try { if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === real) return true; } catch { /* closed meanwhile */ }
      }
    }
    return unreadableGit ? null : false;
  }
  if (process.platform === "darwin") {
    const lsof = whichBin("lsof");
    if (!lsof) return null;
    // lsof exits 1 both when it finds nothing and on its own errors; only an empty, clean answer is a no.
    const open = spawnSync(lsof, ["-t", "--", lock], { encoding: "utf-8", timeout: 15_000 });
    if (open.status === 0 && open.stdout.trim()) return true;
    if (!(open.status === 1 && !open.stdout.trim() && !open.stderr.trim())) return null;
    const cwds = spawnSync(lsof, ["-a", "-c", "git", "-d", "cwd", "-Fn"], { encoding: "utf-8", timeout: 15_000 });
    if (cwds.status === 0) return cwds.stdout.split("\n").some((l) => l.startsWith("n") && within(l.slice(1), places));
    return cwds.status === 1 && !cwds.stdout.trim() && !cwds.stderr.trim() ? false : null;
  }
  return null;
}

/**
 * When `output` is git's report of a write that failed on `cwd`'s index.lock, and that lock is stale (not in use by
 * lockInUse's reading, older than STALE_INDEX_LOCK_MS), remove it and say so on stderr. True when it was removed and the write is
 * worth one more try.
 */
export function clearStaleIndexLock(cwd: string, output: string | null | undefined, env?: NodeJS.ProcessEnv, now = Date.now()): boolean {
  const named = output ? LOCK_EXISTS.exec(output)?.[1] : undefined;
  if (!named) return false;
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel", "--git-path", "index.lock"], { encoding: "utf-8", timeout: 15_000, ...(env ? { env } : {}) });
  const [top, gitPath] = r.stdout?.trim().split("\n") ?? [];
  if (r.status !== 0 || !top || !gitPath) return false;
  const lock = path.resolve(cwd, gitPath);
  // Only the worktree's own index lock: a temporary index (GIT_INDEX_FILE) or another repository's is not ours to judge.
  // Git names it by its real path, which is not always the path the caller gave (/var is /private/var on a Mac).
  const real = (p: string) => path.join(realOr(path.dirname(p)), path.basename(p));
  if (real(path.resolve(cwd, named)) !== real(lock)) return false;
  let mtimeMs: number;
  try { mtimeMs = fs.statSync(lock).mtimeMs; } catch { return true; } // gone since git failed: the retry can take it
  const ageMs = now - mtimeMs;
  if (ageMs <= STALE_INDEX_LOCK_MS) return false;
  if (lockInUse(lock, [top, path.dirname(lock)]) !== false) return false;
  try { fs.unlinkSync(lock); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false; }
  console.error(`Removed stale git lock ${lock} (${Math.round(ageMs / 1000)}s old, no process had it open and no git was working there); retrying once`);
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
