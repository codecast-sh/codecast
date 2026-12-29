// What the Merge station (mergeStation.ts) holds on this machine while it
// works: the checkout's merge lock, and a worktree of its own to rebase and
// deploy from. The lease that orders deploys across machines is the server's
// (land/repoLease.ts).
//
// The lock makes rebase, before-merge deploys and the merge one critical
// section per checkout: two stations never share a scratch tree's sweep, and
// never interleave their convex deploys from here. It lives beside convex's
// own deploy lock, under the repository's common git dir, so every worktree
// of the checkout shares it.

import type { ChildProcess } from "../proc.js";
import { watchSteps } from "../land/stepProgress.js";
export type { StepTiming } from "../land/stepProgress.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { defaultExec, sleepSync, type Wait } from "../lineMerge.js";
import { NoRoomToMake } from "../workspace/materializeSlot.js";
import { DiskFullError } from "../diskFull.js";

/** A checkout the station rebases and runs the before-merge steps in. `setup` installs what the steps need (the
 *  workspace's env files and dependencies); a merge with no step to run never pays for it, and `again` runs it anew
 *  when the dependencies changed under the tree. */
export type ScratchTree = { path: string; setup: (again?: boolean) => Promise<void>; release: () => Promise<void> };

const LOCK_POLL_MS = 2000;
const SCRATCH_PREFIX = "merge-scratch-";
/** Older than any Merge station may run (change.cast gives it 3600s, and a deploy it started may outlive it): a
 *  scratch tree this old has no step running in it, so the sweep may remove it. */
export const SCRATCH_STALE_MS = 3 * 3_600_000;
/** How long a step gets to stop after SIGTERM before its tree is left for the sweep instead. */
const STOP_GRACE_MS = 60_000;
/** How many times a tree is asked for, and the pause between tries. */
const TREE_ATTEMPTS = 3;
const TREE_RETRY_MS = 10_000;

// EPERM: the process lives but belongs to someone else; only "no such process" is dead.
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === "EPERM"; } };

const commonDir = (cwd: string) => defaultExec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd).stdout.trim() || path.join(cwd, ".git");

/** The repository's main checkout, whichever worktree `cwd` is in: scratch trees go under it, never nested in a run's worktree. */
export function mainCheckout(cwd: string): string {
  const common = commonDir(cwd);
  if (path.basename(common) === ".git") return path.dirname(common);
  return defaultExec("git", ["rev-parse", "--show-toplevel"], cwd).stdout.trim() || cwd;
}

/** When a process started, as `ps` says it: with its pid, the identity a reused pid cannot fake. Empty when unknown. */
function startedAt(pid: number): string {
  return defaultExec("ps", ["-o", "lstart=", "-p", String(pid)], "/").stdout.trim().replace(/\s+/g, " ");
}

const readLock = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8").trim(); } catch { return null; } };

/** The lock's holder is gone: its pid is dead, or now belongs to a process started at another time (a reboot reused
 *  it). A lock with no pid yet (its maker died between making and writing it) is gone once it is old. */
export function holderGone(content: string, file: string): boolean {
  const [pid, ...start] = content.split(" ");
  if (!Number(pid)) { try { return Date.now() - fs.statSync(file).mtimeMs > 30_000; } catch { return false; } }
  if (!alive(Number(pid))) return true;
  // A `ps` that answers nothing (a transient failure) proves nothing: only a different start time means a reused pid.
  const now = start.length ? startedAt(Number(pid)) : "";
  return now !== "" && now !== start.join(" ");
}

/**
 * Take the checkout's merge lock, waiting while a live station holds it. The lock is a file made with O_EXCL that
 * names its holder's pid and start time. A lock whose holder is gone is removed only under a takeover claim (a
 * directory made atomically, so one waiter at a time), and only when it still holds the content judged gone, so a
 * lock another waiter took meanwhile is never removed; then every waiter races on O_EXCL again. A station reads its
 * lock back to be sure it holds it, and tries again when it cannot.
 */
export async function takeMergeLock(cwd: string, log: (line: string) => void): Promise<() => void> {
  const lock = path.join(commonDir(cwd), "codecast", "merge.lock");
  const claim = `${lock}.takeover`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const me = `${process.pid} ${startedAt(process.pid)}`.trim();
  let told = "";
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, me);
      fs.closeSync(fd);
      if (readLock(lock) === me) break;
      continue;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    const seen = readLock(lock);
    if (seen === null) continue;
    if (holderGone(seen, lock)) {
      try {
        fs.mkdirSync(claim);
      } catch {
        // Another waiter is taking it over; a claim its maker abandoned is cleared once old.
        try { if (Date.now() - fs.statSync(claim).mtimeMs > 30_000) fs.rmSync(claim, { recursive: true, force: true }); } catch {}
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      try { if (readLock(lock) === seen) fs.rmSync(lock, { force: true }); } finally { fs.rmSync(claim, { recursive: true, force: true }); }
      continue;
    }
    const pid = seen.split(" ")[0] || "unknown";
    if (told !== pid) { log(`waiting for the merge already running in this checkout (pid ${pid}) to finish`); told = pid; }
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  const release = () => { if (readLock(lock) === me) fs.rmSync(lock, { force: true }); };
  process.once("exit", release);
  return release;
}

/** Release the scratch trees stations left behind (killed before their cleanup ran): only workspaces marked as the
 *  Merge station's own, older than any station runs, whose maker is gone. A workspace merely named like one is a
 *  person's and stays. Called under the merge lock, and by a deploy step before it takes a tree: a tree it removes has
 *  no live maker, and a release another sweep already made fails here quietly. */
export async function sweepScratchTrees(repo: string, now = Date.now()): Promise<void> {
  const { listStates } = await import("../workspace/contract.js");
  const { releaseWorkspace } = await import("../workspace/lifecycle.js");
  for (const s of listStates(repo)) {
    const p = s.purpose;
    if (p?.kind !== "merge-scratch" || !s.name.startsWith(SCRATCH_PREFIX) || now - p.started_at < SCRATCH_STALE_MS || alive(p.pid)) continue;
    await releaseWorkspace(repo, s.name).catch(() => {});
    if (s.branch === `codecast/${s.name}`) defaultExec("git", ["branch", "-D", s.branch], repo);
  }
}

/** The steps running now, each in a process group of its own (runShell's onChild). */
const running = new Set<ChildProcess>();

export function trackStep(child: ChildProcess): void {
  running.add(child);
  child.once("close", () => running.delete(child));
}

/** Stop every running step's whole process group with SIGTERM (deploy.sh's launchd job boots itself out on it), or
 *  `signal`, and wait until each group is gone. False when one is still running after the grace: its tree must stay. */
/** A station's watch over its steps under the lease: a step's progress rides the lease's renewals, and one stalled past
 *  the bound is stopped (killed if it ignores SIGTERM) before the lease goes to the line (a deploy.sh sat 48 minutes
 *  idle on 2026-12-14); a lease lost any other way stops the running step too. */
export const watchStationSteps = (dir: string) => watchSteps(dir, trackStep, () => stopSteps().then((ok) => ok || stopSteps(undefined, "SIGKILL")));

export async function stopSteps(graceMs = STOP_GRACE_MS, signal: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
  const live = [...running].filter((c) => c.exitCode === null && c.signalCode === null && c.pid);
  for (const c of live) { try { process.kill(-c.pid!, signal); } catch {} }
  const until = Date.now() + graceMs;
  const ended = await Promise.all(live.map((c) => new Promise<boolean>((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), graceMs);
    c.once("close", () => { clearTimeout(timer); resolve(true); });
  })));
  if (!ended.every(Boolean)) return false;
  // `close` says only that nothing writes to the step's output any more: a member writing elsewhere may still run,
  // and one that has exited stays in the group until whatever adopted it reaps it.
  while (live.some((c) => alive(-c.pid!))) {
    if (Date.now() >= until) return false;
    await new Promise((res) => setTimeout(res, 20));
  }
  return true;
}

/** The sha the merge landed as, once it has (merge.json is written first): a station stopped after that point still
 *  merged, and says so with exit 0, so the graph does not call a merged change "not merged". */
let landed: string | null = null;
export function noteLanded(sha: string | null): void { landed = sha; }
export const landedAs = (): string | null => landed;

/** How many trees hold a signal handler here, which ends the process itself once its tree is released. */
let treeExits = 0;
export const treeOwnsExit = (): boolean => treeExits > 0;

/** What production may be left on if the station is stopped now: set while a step goes out again from main to
 *  replace a deploy, so a stop in the middle says so on the way out. */
let restoring: string | null = null;
export function noteRestoring(what: string | null): void { restoring = what; }

/** What a signalled station finishes before a tree's handler here may exit the process: its lease's release, which
 *  must not be cut off by a tree released first. */
let exitHold: Promise<unknown> = Promise.resolve();
export function holdExit(work: Promise<unknown>): void { exitHold = Promise.all([exitHold, work.catch(() => {})]); }

/** On SIGTERM or SIGINT: stop the running step, then release the tree; a step that will not stop leaves its tree to
 *  the age-based sweep. Returns whether the tree was released. */
export async function shutDown(release: () => Promise<void>, graceMs = STOP_GRACE_MS): Promise<boolean> {
  if (!(await stopSteps(graceMs))) return false;
  await release();
  return true;
}

/** A tree from `make`, asked for again when refused: making a worktree can be refused for a moment (another acquire
 *  holds the machine's port reservations, or a crashed one's lock is being cleared). Each refusal is said with `why`,
 *  what the tree is for ("to rebase in"); the last one comes back as the error. */
export async function treeWithRetries(make: () => Promise<ScratchTree>, why: string, log: (line: string) => void, wait: Wait = sleepSync): Promise<ScratchTree | { error: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await make();
    } catch (err) {
      const said = err instanceof Error ? err.message : String(err);
      // Out of the wait its caller gave it (makingWithin): another try would only fail the same way.
      // A disk short of room (diskFull.ts) does not free itself in the seconds between tries either.
      if (err instanceof NoRoomToMake || err instanceof DiskFullError) return { error: said };
      if (attempt >= TREE_ATTEMPTS) return { error: `could not make a worktree ${why} after ${TREE_ATTEMPTS} tries: ${said}` };
      log(`could not make a worktree ${why} (try ${attempt} of ${TREE_ATTEMPTS}): ${said}; trying again in ${TREE_RETRY_MS / 1000}s`);
      wait(TREE_RETRY_MS);
    }
  }
}

/** A worktree acquired the way a run's is (`cast ws`), marked as the station's own, without its setup until `setup`
 *  asks for it. Released on SIGTERM or SIGINT once its step has stopped; a SIGKILL leaves it to the sweep. The Merge
 *  station's trees. */
export async function acquiredTree(repo: string, at: string): Promise<ScratchTree> {
  const { acquireWorkspace, healWorkspace, releaseWorkspace } = await import("../workspace/lifecycle.js");
  const { makingFirst } = await import("../workspace/materializeSlot.js");
  const name = `${SCRATCH_PREFIX}${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const branch = `codecast/${name}`;
  const purpose = { kind: "merge-scratch" as const, pid: process.pid, started_at: Date.now() };
  const { workspace } = await makingFirst(() => acquireWorkspace(repo, name, { branch, startPoint: at, purpose, noPorts: true, skipHooks: true, skipSetup: true, despiteDiskHold: true }));
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    treeExits--;
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.off(sig, onSignal);
    await releaseWorkspace(repo, name).catch(() => {});
    defaultExec("git", ["branch", "-D", branch], repo);
  };
  function onSignal(sig: NodeJS.Signals) {
    if (restoring) console.log(`stopped while ${restoring}: production may run a backend the default branch lacks until the next merge or deploy`);
    void shutDown(release).finally(() => exitHold).finally(() => {
      if (landed) { console.log(landed); process.exit(0); }
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, onSignal);
  treeExits++;
  let setUp = false;
  return {
    path: workspace.path,
    setup: async (again = false) => { if (!setUp || again) { await makingFirst(() => healWorkspace(repo, name)); setUp = true; } },
    release,
  };
}
