/**
 * A machine whose disk is full takes no line runs until it has room again.
 *
 * Union's two line hosts filled to 100% with run worktrees on 2026-10-24, and
 * every run placed on them then failed at Start in 14 seconds ("git worktree
 * add -b ...: error: unable to write file ..."): 100 runs in one hour, each
 * counted as its problem failing, while the live flow kept admitting more. A
 * failure the disk caused is the machine's, not the problem's. The run that
 * hit it latches a hold here; the heartbeat then offers the machine's line
 * checkouts with no runs (lineSlots.ts), so admission places nothing there,
 * and the problem goes back to the line's queue. The hold lifts once the disk
 * has resumeBytes free again (the host sweep, hostDiskSweep.ts, is what
 * usually frees it). A disk below floorBytes holds without a failure.
 *
 * The same hold keeps new trees off the disk (diskRoomShort): a new worktree
 * is refused (workspace/lifecycle.ts acquireWorkspace) and Local CI waits for
 * room (machineSlot.ts). offload-2 went from 86% to 100% full in under four
 * hours of new worktrees on 2026-12-22 and lost the daemon's own writes
 * (ct-116849). Work already running is never stopped by it: a run under way
 * still gets the trees it needs to finish (AcquireOptions.despiteDiskHold),
 * and removing trees never asks it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";

const GiB = 1024 ** 3;
// Room for a run: a checkout with its installs is about 1.5 GB (Union's hosts held ~1.4 GB a worktree).
export const floorBytes = (size: number) => Math.min(size * 0.05, 15 * GiB);
export const resumeBytes = (size: number) => Math.min(size * 0.1, 30 * GiB);

export type DiskSpace = { free: number; size: number };

const ENOSPC_RE = /\bENOSPC\b|no space left on device|disk quota exceeded|\bEDQUOT\b/i;
// git reports a full disk this way, with no errno text: "error: unable to write file ...".
const WRITE_FAILED_RE = /unable to write|could not write|failed to write|write error|short write/i;

/** The free and whole bytes of the disk holding `dir`, or null when they cannot be read. */
export function diskSpace(dir: string): DiskSpace | null {
  try {
    const s = fs.statfsSync(dir);
    return s.blocks > 0 ? { free: s.bavail * s.bsize, size: s.blocks * s.bsize } : null;
  } catch {
    return null;
  }
}

/** Where the hold reads the disk; tests set `read` to a disk of their own. */
export const diskProbe: { read: (dir: string) => DiskSpace | null } = { read: diskSpace };

/** Free space on the disk holding `dir`, as a share of its size (0 to 1), or null when it cannot be read. */
export function freeDiskShare(dir: string): number | null {
  const d = diskSpace(dir);
  return d ? d.free / d.size : null;
}

/** Whether `error` is the disk filling: its words, and a disk that is in fact (nearly) full. */
export function isDiskFullError(error: string, space: DiskSpace | null): boolean {
  if (!space) return false;
  if (ENOSPC_RE.test(error)) return space.free < resumeBytes(space.size);
  return WRITE_FAILED_RE.test(error) && space.free < floorBytes(space.size);
}

type Latch = { at: number; dir: string; error: string };
const latchFile = () => codecastPath("disk-full.json");

function readLatch(): Latch | null {
  try {
    const l = JSON.parse(fs.readFileSync(latchFile(), "utf-8"));
    return typeof l?.dir === "string" ? l : null;
  } catch {
    return null;
  }
}

const sizeWords = (bytes: number) => bytes < GiB ? `${Math.round(bytes / 1024 ** 2)} MB` : `${(bytes / GiB).toFixed(1)} GB`;
const fullWords = (d: DiskSpace | null) => d ? `${Math.round((1 - d.free / d.size) * 100)}% full, ${sizeWords(d.free)} free` : "full";

/**
 * Why line runs may not start on the disk holding `dir` now, or null when they
 * may. A latch whose disk has room again is cleared here.
 */
export function diskFullHold(dir: string, space = diskProbe.read(dir)): string | null {
  if (space && space.free < floorBytes(space.size)) return `disk ${fullWords(space)}`;
  const latch = readLatch();
  if (!latch) return null;
  let sameDisk = false;
  try { sameDisk = fs.statSync(latch.dir).dev === fs.statSync(dir).dev; } catch { sameDisk = path.resolve(latch.dir) === path.resolve(dir); }
  if (!sameDisk) return null;
  if (space && space.free >= resumeBytes(space.size)) {
    try { fs.unlinkSync(latchFile()); } catch {}
    return null;
  }
  return `disk ${fullWords(space)} (a run failed on it: ${latch.error.split("\n")[0].slice(0, 160)})`;
}

/**
 * Why new work that writes a tree (a worktree, a Local CI run) may not start on
 * the disk holding `dir` now, with the room it waits for, or null when it may.
 * A disk whose free space cannot be read holds only on a latch: a failed statfs
 * says nothing about the disk, and refusing on it would stop every new tree on
 * the machine with nothing that could lift the hold, while a disk that is in
 * fact full still fails the write itself, as it did before this check.
 */
export function diskRoomShort(dir: string, space = diskProbe.read(dir)): string | null {
  const hold = diskFullHold(dir, space);
  if (!hold || !space) return hold;
  const need = space.free < floorBytes(space.size) ? floorBytes(space.size) : resumeBytes(space.size);
  return `${hold}; new work waits for ${sizeWords(need)} free`;
}

/** `cast ws acquire` exits with this when the disk refused the tree (DiskFullError), so a script can tell it apart. */
export const DISK_FULL_EXIT = 3;

/** A new worktree refused because its disk is short of room. */
export class DiskFullError extends Error {
  override name = "DiskFullError";
}

/** Why no new worktree may be made in `repoRoot` now, worded for whoever asked, or null when one may. */
export function worktreeDiskRefusal(repoRoot: string): string | null {
  const short = diskRoomShort(repoRoot);
  return short && `no new worktree on ${os.hostname()}: ${short}. Free space (cast ws ls, then cast ws destroy <name> for trees whose work is done) or work on another machine`;
}

/**
 * When `error`, met by a run working in `dir`, is the disk filling: latch the
 * hold and return the run's fail reason, which names the machine and says the
 * problem goes back to the queue. Null for any other error.
 */
export function diskFullFailReason(dir: string, error: string, task?: string, now = Date.now()): string | null {
  const space = diskSpace(dir);
  if (!isDiskFullError(error, space)) return null;
  try {
    fs.mkdirSync(path.dirname(latchFile()), { recursive: true });
    fs.writeFileSync(latchFile(), JSON.stringify({ at: now, dir, error: error.slice(0, 1000) } satisfies Latch));
  } catch {}
  return `${os.hostname()} ran out of disk (${fullWords(space)}): this is the machine's failure, not the problem's. The machine takes no line runs until its disk has room again${task ? `, and ${task} goes back to the line's queue` : ""}. ${error}`;
}

/** Put a problem whose run the machine failed back in the line's queue (`cast line requeue`): whether it went, and what the server said. */
export async function requeueAfterDiskFull(post: (route: string, body: Record<string, unknown>) => Promise<any>, task: string): Promise<{ queued: boolean; text: string }> {
  try {
    const r = await post("/cli/line/requeue", { task });
    return r?.queued ? { queued: true, text: r.queued } : { queued: false, text: `could not put ${task} back in the queue${r?.error ? `: ${r.error}` : ""}` };
  } catch (err) {
    return { queued: false, text: `could not put ${task} back in the queue: ${err instanceof Error ? err.message : String(err)}` };
  }
}
