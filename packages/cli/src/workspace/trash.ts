/**
 * Deferred deletion for destroyed worktrees.
 *
 * Unlinking a worktree takes seconds — node_modules alone is hundreds of
 * thousands of files — and `cast ws destroy` used to wait for all of it. A
 * rename is one directory entry, so destroy hands the tree to a `_trash-<uuid>`
 * sibling and returns; the bytes go later. The delay is the second reason:
 * a destroy of the wrong workspace is recoverable until the next workspace
 * operation sweeps the trash past its grace period (ct-49542).
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HeldFileLock, tryFileLockSync } from "../lockFile.js";
import { execFileAsync, spawn } from "../proc.js";
import { mayBeHeld, unplacedHeld } from "./heldRecord.js";
import { heldReason, refuseHeld } from "./treePolicy.js";

export const TRASH_PREFIX = "_trash-";

/** How long a destroyed worktree stays on disk before a sweep may delete it. */
export const TRASH_GRACE_MS = 5 * 60_000;

/** Trash a detached sweep has claimed. Its rm runs on, so another sweep
 *  leaves it alone for SWEEP_RETRY_MS and takes it again only if that rm died. */
export const SWEEPING_PREFIX = `${TRASH_PREFIX}sweeping-`;
export const SWEEP_RETRY_MS = 60 * 60_000;

/** Destroyed trash a recheck has claimed (destroyGuard.ts reapDestroyed); taken again when that died, after CHECK_RETRY_MS. */
export const CHECKING_PREFIX = `${TRASH_PREFIX}checking-`;
export const CHECK_RETRY_MS = 15 * 60_000;

/** Where `cast ws destroy` marks a trashed tree for the recheck before its delete: in its own git directory when it
 *  has one (out of every listing git makes), else at its top. */
export function destroyMarkOf(tree: string, inGitDir: boolean): string {
  return inGitDir ? path.join(tree, ".git", "codecast-destroy.json") : path.join(tree, ".codecast-destroy.json");
}

const isMarked = (tree: string) => fs.existsSync(destroyMarkOf(tree, true)) || fs.existsSync(destroyMarkOf(tree, false));

/**
 * One background delete per user and filesystem at a time. Every workspace operation used to start its own rm, and a
 * claim older than SWEEP_RETRY_MS was taken again while its first rm still ran: on intern-box-m4pro (Dec 16) 60 rm
 * processes sat in uninterruptible wait on 82 claims, some for 7 hours, while the disk ran far under its IOPS limit.
 * The lock's holder is the rm doing the deleting; a sweep that finds it alive claims and starts nothing, and the trash
 * waits for the next sweep. The recheck of destroyed trees (destroyGuard.ts reapDestroyed) deletes under the same lock,
 * one tree at a time (removeUnderSweepLock). A holder older than SWEEP_LOCK_MAX_MS counts as stuck, so a hung rm costs
 * one extra delete every twelve hours instead of stopping all deletes.
 */
export const SWEEP_LOCK_MAX_MS = 12 * 60 * 60_000;

/** The sweep lock for the filesystem holding `dir` (null when `dir` is gone). Tests point it elsewhere with
 *  CODECAST_TRASH_SWEEP_LOCK_DIR, so a fake spawner's return value never reads as a live holder outside the test. */
export function sweepLockPath(dir: string, lockDir = process.env.CODECAST_TRASH_SWEEP_LOCK_DIR || os.tmpdir()): string | null {
  let dev: number;
  try {
    dev = fs.statSync(dir).dev;
  } catch {
    return null;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(lockDir, `codecast-trash-sweep-${uid}-${dev}.lock`);
}

const NO_LOCK: HeldFileLock = { release: () => {}, handTo: () => {} };

/** Take the sweep lock of the filesystem holding `dir`, or null while another delete holds it. A lock that cannot be
 *  written at all (an unwritable temp dir) never stops a delete. */
function takeSweepLock(dir: string): HeldFileLock | null {
  const lock = sweepLockPath(dir);
  if (!lock) return NO_LOCK;
  try {
    return tryFileLockSync(lock, { staleMs: SWEEP_LOCK_MAX_MS });
  } catch {
    return NO_LOCK;
  }
}

/** Run `fn` while no delete runs on the disk holding `dir`; throws while one does. */
export function betweenDeletes<T>(dir: string, fn: () => T): T {
  const lock = takeSweepLock(dir);
  if (!lock) throw new Error("another delete is running on this disk");
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** Hand the lock to the detached rm now deleting, or release it when nothing runs on. */
function passSweepLock(lock: HeldFileLock, pid: number | undefined): void {
  if (pid) lock.handTo(pid);
  else lock.release();
}

/** Where a checkout keeps its worktrees, relative to its root. */
export const WORKTREES_DIR = ".codecast/worktrees";

/**
 * Every worktrees root of the repository `checkout` belongs to: the outermost checkout's, that of each worktree git
 * lists wherever it stands (`.claude/worktrees`, `.conductor`), and that of each folder in one of those. A tree is trashed beside where it stood, so one destroyed under a worktree
 * leaves its trash there, where no later operation may ever run: a cloud host at 98% disk held three such trees, about
 * 9.5 GB, under parents that were kept (2026-12-21). Trash and symlinks are never walked into.
 */
export async function worktreeRoots(checkout: string): Promise<string[]> {
  const nested = checkout.indexOf(`/${WORKTREES_DIR}/`);
  const listed = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: checkout, encoding: "utf-8", timeout: 60_000 })
    .then((r) => String(r.stdout).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)), () => [] as string[]);
  const roots: string[] = [];
  const seen = new Set<string>();
  const walk = (root: string) => {
    let entries: fs.Dirent[];
    try {
      const real = fs.realpathSync(root);
      if (seen.has(real)) return;
      seen.add(real);
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return; // no worktrees here
    }
    roots.push(root);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(TRASH_PREFIX)) walk(path.join(root, e.name, WORKTREES_DIR));
    }
  };
  for (const at of [nested < 0 ? checkout : checkout.slice(0, nested), ...listed]) walk(path.join(at, WORKTREES_DIR));
  return roots;
}

/** Trash that may be a listed tree, with nothing to say which. The name is a lasting mark: whatever stands where later, no
 *  sweep deletes it. It goes back when it proves to be a listed tree, and otherwise only a person lets it go (letGo). */
export const KEPT_PREFIX = `${TRASH_PREFIX}kept-`;

/** A name for trash of the folder called `was`, which it carries after an `@` for formerPathOf; without it when the folder's name leaves no room. */
function trashName(prefix: string, was: string | null): string {
  const plain = `${prefix}${randomUUID()}`;
  return was && Buffer.byteLength(was) <= 200 ? `${plain}@${was}` : plain;
}

const folderIn = (trash: string): string | null => /^[^@]*@(.+)$/.exec(path.basename(trash))?.[1] ?? null;

/** Rename `target` to a trash sibling and return the new path. Throws, with it untouched, when the host's never-touch list covers it. */
export function moveToTrash(target: string): string {
  refuseHeld(target);
  const trashPath = path.join(path.dirname(target), trashName(TRASH_PREFIX, path.basename(target)));
  fs.renameSync(target, trashPath);
  // Why: a rename leaves the directory's own mtime untouched, and the sweep
  // ages trash by mtime — without this an idle worktree is swept at once.
  const now = new Date();
  try {
    fs.utimesSync(trashPath, now, now);
  } catch {
    /* an unstampable trash dir is swept early, never late */
  }
  return trashPath;
}

/** What a destroy does to its trash once renamed (destroyGuard.ts destroyTrashHooks), and how it undoes that. */
export type TrashHooks = { prepare: (trash: string) => Promise<void>; undo: (trash: string) => void };

/**
 * Trash `tree`, run `finish`, the rest of its destroy, and return where the trash is. When that fails the tree goes back where it stood: a
 * destroy that reports a failure must not leave the tree, and work only it holds, for the next sweep to delete.
 */
export async function trashWhile(tree: string, finish: () => Promise<unknown>, hooks?: TrashHooks): Promise<string> {
  const trash = moveToTrash(tree);
  try {
    await hooks?.prepare(trash);
    await finish();
  } catch (err) {
    try {
      hooks?.undo(trash);
      fs.renameSync(trash, tree);
    } catch (back) {
      throw new Error(`${(err as Error).message}; its tree could not be put back (${(back as Error).message}) and is at ${trash}, which is deleted after ${TRASH_GRACE_MS / 60_000} minutes`);
    }
    throw err;
  }
  return trash;
}

/** Where the tree in `trash` stood, as the mark of its destroy or its name says; null for trash an older codecast made. */
export function formerPathOf(trash: string): string | null {
  for (const inGitDir of [true, false]) {
    try {
      const former = JSON.parse(fs.readFileSync(destroyMarkOf(trash, inGitDir), "utf-8"))?.formerPath;
      if (typeof former === "string") return former;
    } catch { /* no mark here */ }
  }
  const was = folderIn(trash);
  if (was?.startsWith("%2F")) try { return decodeURIComponent(was); } catch { /* a folder of that odd name */ } // leaveForSweep moved it
  return was && path.join(path.dirname(trash), was);
}

/**
 * Why no sweep may delete this trash, or null: the never-touch list covers where it lies, or where the tree stood. A
 * runner that started on an older codecast never asks the list, and its trash does not say where it stood, so that is
 * told by what the host noted of its listed trees (heldRecord.ts), and what cannot be told is kept.
 */
export function trashHeld(trash: string): string | null {
  const former = formerPathOf(trash);
  const held = heldReason(trash) ?? (former ? heldReason(former) : unplacedHeld(trash));
  return held ?? (path.basename(trash).startsWith(KEPT_PREFIX) || (!former && mayBeHeld(trash)) ? "it may be a tree on this host's never-touch list, and nothing says which it was" : null);
}

/** Younger trash may still be in the hands of the destroy that made it, which knows it by its first name. Until its mark it is kept by mayBeHeld alone. */
const MARK_AFTER_MS = 30_000;

/** Give trash that may be a listed tree its lasting mark, and return where it is then. Any other trash stays as it is. */
export function markKept(trash: string): string {
  if (path.basename(trash).startsWith(KEPT_PREFIX) || heldReason(trash) || formerPathOf(trash) || unplacedHeld(trash) || !mayBeHeld(trash)) return trash;
  const kept = path.join(path.dirname(trash), trashName(KEPT_PREFIX, null));
  try {
    if (Date.now() - fs.statSync(trash).mtimeMs < MARK_AFTER_MS) return trash;
    fs.renameSync(trash, kept);
    return kept;
  } catch {
    return trash; // kept all the same, and marked at the next look
  }
}

const saidKept = new Set<string>();
/** Name a piece of marked trash in the log, once however many passes see it. */
export function sayKept(trash: string, log: (line: string) => void): void {
  if (!path.basename(trash).startsWith(KEPT_PREFIX) || saidKept.has(trash)) return;
  saidKept.add(trash);
  log(`[WORKTREE-HELD] ${trash} is kept: it may be a tree on this host's never-touch list, and nothing says which it was. No sweep deletes it; \`cast ws unhold ${trash}\` lets it go`);
}

/** Take the mark off a piece of kept trash because a person said so: a later sweep deletes it like any other. */
export function letGo(trash: string): string {
  const plain = path.join(path.dirname(trash), trashName(TRASH_PREFIX, "let-go"));
  fs.renameSync(trash, plain);
  fs.utimesSync(plain, new Date(), new Date());
  return plain;
}

type KeptTrash = { path: string; reason: string };

function trashIn(dir: string, now = Date.now()): { due: string[]; young: string[]; held: KeptTrash[] } {
  const found = { due: [] as string[], young: [] as string[], held: [] as KeptTrash[] };
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.startsWith(TRASH_PREFIX)) continue;
    const full = path.join(dir, entry);
    const reason = trashHeld(full);
    if (reason) {
      found.held.push({ path: markKept(full), reason });
      continue;
    }
    try {
      const grace = entry.startsWith(SWEEPING_PREFIX) ? SWEEP_RETRY_MS : entry.startsWith(CHECKING_PREFIX) ? CHECK_RETRY_MS : TRASH_GRACE_MS;
      (now - fs.statSync(full).mtimeMs < grace ? found.young : found.due).push(full);
    } catch {
      /* gone meanwhile */
    }
  }
  return found;
}

/** Start `file` detached and return its pid; call `onMissing` when the binary is not there. */
type SpawnDetached = (file: string, args: string[], onMissing: () => void) => number | undefined | void;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

function spawnDetached(file: string, args: string[], onMissing: () => void): number | undefined {
  const child = spawn(file, args, { detached: true, stdio: "ignore" });
  // A missing binary fails after spawn returns, as an error event.
  child.on("error", (err) => {
    if (isMissing(err)) onMissing();
    /* any other failure: a later sweep deletes it (a claim once SWEEP_RETRY_MS has passed) */
  });
  child.unref();
  return child.pid;
}

/** Delete `paths` whole in a detached rm at background IO priority (lowPriorityRemove). Without the priority tool
 *  (Windows, a Linux with no util-linux) they go in this process instead: never let trash pile up. */
function removeDetached(paths: readonly string[], run: SpawnDetached, platform: NodeJS.Platform): number | undefined {
  if (!paths.length) return undefined;
  const removePlain = () => {
    for (const p of paths) void fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});
  };
  const [cmd, args] = lowPriorityRemove(paths, platform);
  try {
    return run(cmd, args, removePlain) || undefined;
  } catch (err) {
    if (isMissing(err)) removePlain();
    return undefined;
  }
}

/** Where a sweep finds `trash` later: where it is when that is a worktrees root, else moved into `repoRoot`'s own. Null
 *  when it cannot go there: another disk, or a repository with no worktrees root, where no sweep may ever look. */
function leaveForSweep(trash: string, repoRoot: string): string | null {
  if (path.dirname(trash).endsWith(`/${WORKTREES_DIR}`)) return trash;
  const kept = path.join(repoRoot, WORKTREES_DIR, trashName(TRASH_PREFIX, encodeURIComponent(formerPathOf(trash) ?? trash)));
  try {
    fs.renameSync(trash, kept);
    return kept;
  } catch {
    return null;
  }
}

/** Delete a trashed tree off this process's loop, detached and at background IO priority. While another delete holds
 *  the sweep lock it is left where a sweep of `repoRoot` finds it, or, where none would, deleted all the same. */
export function deleteInBackground(dir: string, repoRoot: string, run: SpawnDetached = spawnDetached, platform = process.platform): void {
  if (trashHeld(dir)) return;
  const lock = takeSweepLock(path.dirname(dir));
  if (!lock && leaveForSweep(dir, repoRoot)) return;
  passSweepLock(lock ?? NO_LOCK, removeDetached([dir], run, platform));
}

/**
 * Claim the due trash in `dirs` and delete it in a detached low-priority rm, one per filesystem, so
 * the caller never waits on it. Deleting one worktree's node_modules took over
 * 13 minutes on a loaded Mac, and acquire used to await it before making the
 * worktree a change flow was waiting on.
 */
export function sweepTrashDetached(dirs: string | readonly string[], run: SpawnDetached = spawnDetached, recheck: (claimed: string[]) => void = recheckDetached): string[] {
  const disks = new Map<string, string[]>();
  for (const dir of [dirs].flat()) {
    const disk = sweepLockPath(dir);
    if (disk) disks.set(disk, [...(disks.get(disk) ?? []), dir]);
  }
  const swept: string[] = [];
  const checking: string[] = [];
  for (const roots of disks.values()) {
    const lock = takeSweepLock(roots[0]);
    if (!lock) continue;
    const claimed: string[] = [];
    for (const full of roots.flatMap((dir) => trashIn(dir).due)) {
      // A tree `cast ws destroy` trashed is judged again before it goes, in a process of its own (`cast ws reap-trash`).
      const marked = isMarked(full);
      const claim = claimTrash(full, marked ? CHECKING_PREFIX : SWEEPING_PREFIX);
      if (claim) (marked ? checking : claimed).push(claim);
    }
    passSweepLock(lock, removeDetached(claimed, run, process.platform));
    swept.push(...claimed);
  }
  if (checking.length) recheck(checking);
  return [...swept, ...checking];
}

/** Rename due trash to a claim under `prefix`, stamped now; null when it went meanwhile or another sweep claimed it. */
function claimTrash(full: string, prefix: string): string | null {
  const claim = path.join(path.dirname(full), trashName(prefix, folderIn(full)));
  try {
    fs.renameSync(full, claim);
  } catch {
    return null;
  }
  const now = new Date();
  try {
    fs.utimesSync(claim, now, now);
  } catch {
    /* an unstamped claim is retried early, never late */
  }
  return claim;
}

/** Start `cast ws reap-trash` on claimed destroyed trash, detached; a claim it never finishes is taken again after CHECK_RETRY_MS. */
function recheckDetached(claimed: string[]): void {
  void import("../selfExec.js").then(({ selfExecArgv }) => {
    const [cmd, ...args] = selfExecArgv("ws", "reap-trash", ...claimed);
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => { /* taken again by a later sweep */ });
    child.unref();
  }).catch(() => {});
}

type Run = (file: string, args: string[], opts: { timeout: number }) => Promise<unknown>;

/**
 * The command that deletes `dirs` at background IO priority, so a node_modules
 * delete cannot starve the daemon's own writes: `ionice -c3` (idle class; `-t`
 * runs rm even where the class cannot be set) on Linux, `taskpolicy -b` on
 * macOS. Linux honours the class only under an IO scheduler that reads it (bfq,
 * mq-deadline); `none`, common on NVMe, ignores it.
 */
export function lowPriorityRemove(dirs: readonly string[], platform = process.platform): [string, string[]] {
  return platform === "darwin"
    ? ["taskpolicy", ["-b", "rm", "-rf", "--", ...dirs]]
    : ["ionice", ["-c3", "-t", "rm", "-rf", "--", ...dirs]];
}

const runFile: Run = (file, args, opts) => execFileAsync(file, args, opts);

/** Delete `dirs` whole at background IO priority (lowPriorityRemove) and wait for it, or in this process when the priority tool is missing. */
export async function removeAtLowPriority(dirs: readonly string[], run: Run = runFile, platform = process.platform): Promise<void> {
  if (!dirs.length) return;
  const [cmd, args] = lowPriorityRemove(dirs, platform);
  try {
    await run(cmd, args, { timeout: 60 * 60_000 });
  } catch (err) {
    if (!isMissing(err)) return; // a partial delete is retried by the next sweep
    for (const full of dirs) await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

/** Delete one trashed tree under the sweep lock and wait for it; false, with the tree untouched, while another delete holds it. */
export async function removeUnderSweepLock(tree: string): Promise<boolean> {
  const lock = takeSweepLock(path.dirname(tree));
  if (!lock) return false;
  try {
    await removeAtLowPriority([tree]);
  } finally {
    lock.release();
  }
  return true;
}

/** Delete trash siblings in `dir` older than the grace period, at background IO priority, and wait for it. `waiting` is
 *  the due trash left for a later sweep because another delete holds the sweep lock, `held` what the never-touch list keeps. */
export async function sweepTrashAtLowPriority(dir: string, run: Run = runFile, platform = process.platform): Promise<{ swept: string[]; young: string[]; waiting: string[]; held: KeptTrash[] }> {
  const { due, young, held } = trashIn(dir);
  if (!due.length) return { swept: [], young, waiting: [], held };
  const lock = takeSweepLock(dir);
  if (!lock) return { swept: [], young, waiting: due, held };
  const plain = due.filter((full) => !isMarked(full));
  try {
    await removeAtLowPriority(plain, run, platform);
  } finally {
    lock.release(); // reapDestroyed below takes it for each tree it deletes
  }
  const swept = plain.filter((full) => !fs.existsSync(full));
  // A tree `cast ws destroy` trashed is judged again first: one that changed since goes back, and its asker is told.
  for (const full of due.filter(isMarked)) {
    const claim = claimTrash(full, CHECKING_PREFIX);
    if (!claim) continue;
    const { reapDestroyed } = await import("./destroyGuard.js");
    const reaped = await reapDestroyed(claim).catch(() => null);
    if (reaped?.deleted && !fs.existsSync(claim)) swept.push(full);
  }
  return { swept, young, waiting: [], held };
}
