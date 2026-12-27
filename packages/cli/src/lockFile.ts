/**
 * One cross-process lock for the whole CLI: a pid-stamped file created with
 * O_EXCL, stolen when its holder is dead or has held it past the staleness
 * bound.
 *
 * This is the machine that ended the browser restart stampede (see
 * browser/instance.ts `acquireStartLock`), lifted out of it so the computer
 * helper's launch and bundle swap get the same guarantees instead of a second
 * implementation of the same three hazards:
 *
 *  - the holder exits through `process.exit`, which does NOT run `finally`, so
 *    the release rides an `exit` listener;
 *  - agents wrap these commands in `timeout`, and Node's default disposition
 *    for SIGTERM/SIGINT/SIGHUP terminates without running `exit` listeners, so
 *    each signal gets a handler that releases and re-raises;
 *  - SIGKILL cannot be caught at all, which is what the staleness reclaim is
 *    for: a dead holder pid, or a holder older than `staleMs`, loses the lock.
 *
 * Reclaiming is the one step that removes a file somebody else created, so it
 * is serialised (breakStaleLock): two waiters that both judged the same lock
 * abandoned must not each remove "it", because the second removal lands on the
 * lock the first waiter has just taken.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isPidAliveStrict as isPidAlive } from "./pidAlive.js";
import { processStartOf } from "./processStart.js";

// How long a lock file may stay unreadable before it counts as a corpse rather
// than a holder that has not finished writing its stamp. Generous next to the
// three syscalls it covers, and far under any staleMs, so a genuinely corrupt
// lock still clears on the next poll.
const HOLDER_STAMP_GRACE_MS = 2_000;

function lockFileAgeMs(lockFile: string): number {
  try {
    return Date.now() - fs.statSync(lockFile).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY; // gone: not a holder to wait for
  }
}

/**
 * Who holds an existing lock file: its live holder, "stale" when the
 * holder is dead or held it past `staleMs` (SIGKILL leaves no release),
 * "young" for an unreadable file too new to be abandoned, or "gone" when it was
 * released since the caller's create failed.
 *
 * Why "young": create/write/close is three syscalls, so the winner of the
 * O_EXCL race publishes an EMPTY file for a moment. Reading that as "no pid,
 * therefore stale" makes the loser delete a live holder's lock and take one of
 * its own — two processes then both believe they hold it, which a 4-process
 * 15-round stress reproduced 4 times. An unreadable file OLDER than the grace
 * is still a corpse.
 *
 * Why "gone": a released lock is free, not stale. Judging it stale sent a
 * waiter on to reclaim it, and its rename then moved a newcomer's live lock
 * aside; the newcomer released into an empty path and the link back restored
 * its lock with no one left to remove it, so every waiter timed out behind a
 * live pid (real.test.ts's 8-writer claim test, red twice in CI at 10.2s).
 */
function lockHolder(lockFile: string, staleMs: number): Holder {
  let holder: { pid?: number; at?: number; started?: string } | null = null;
  try {
    holder = JSON.parse(fs.readFileSync(lockFile, "utf-8"));
  } catch {
    /* unreadable — a corpse, or a holder still mid-write */
  }
  if (!holder) {
    const ageMs = lockFileAgeMs(lockFile);
    if (ageMs === Number.POSITIVE_INFINITY) return "gone";
    if (ageMs < HOLDER_STAMP_GRACE_MS) return "young";
  }
  holder ??= {};
  if (!holder.pid || !isPidAlive(holder.pid) || pidReused(holder.pid, holder.started) || !holder.at || Date.now() - holder.at > staleMs) return "stale";
  return { pid: holder.pid, at: holder.at };
}

/** Whether `pid` is another process than the one that stamped `started`. A stamp without one (a lock that expires by
 *  age, or an older cast's), and a start nothing can say, read as the same process: a live holder never loses its lock. */
function pidReused(pid: number, started: unknown): boolean {
  if (typeof started !== "string" || !started) return false;
  const now = processStartOf(pid);
  return now !== null && now !== started;
}

type Holder = { pid: number; at: number } | "stale" | "young" | "gone";

/** Create `file` holding `stamp`, only if nothing is there. Null when created, else why not: EEXIST for a file already
 *  there, any other code for a filesystem that refused (an unwritable directory, a full disk). */
function createStamped(file: string, stamp: string): NodeJS.ErrnoException | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (err) {
    return err as NodeJS.ErrnoException;
  }
  try {
    fs.writeSync(fd, stamp);
    return null;
  } catch (err) {
    fs.rmSync(file, { force: true });
    return err as NodeJS.ErrnoException;
  } finally {
    fs.closeSync(fd);
  }
}

// A reclaim is a re-read and an unlink. A claim on it older than this was left
// by a waiter killed between the two (or its pid has since been reused).
const BREAK_CLAIM_STALE_MS = 10_000;

/** What a lock or claim file holds, with enough identity (inode and mtime
 *  beside the bytes) to tell it from a successor at the same path. */
function fileIdentity(file: string): { id: string; text: string; ageMs: number } | null {
  try {
    const text = fs.readFileSync(file, "utf-8");
    const st = fs.statSync(file);
    return { id: `${st.ino}:${st.mtimeMs}:${text}`, text, ageMs: Date.now() - st.mtimeMs };
  } catch {
    return null;
  }
}

const newStamp = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ pid: process.pid, at: Date.now(), ...extra, token: randomBytes(8).toString("hex") });

/** Remove `file` only while it still carries `stamp`: a holder that lost its
 *  lock to the staleness bound must not delete the lock of whoever took it. */
function removeIfOurs(file: string, stamp: string): void {
  try {
    if (fs.readFileSync(file, "utf-8") === stamp) fs.unlinkSync(file);
  } catch {
    /* already released */
  }
}

/**
 * Take the right to reclaim `lockFile`: an O_EXCL file beside it. Returns the
 * stamp to release it with, or null when another waiter is reclaiming now.
 *
 * A claim whose owner died mid-reclaim is itself cleared by rename-to-claim:
 * rename is atomic, so of several waiters that judged the same claim dead only
 * one moves it, and that one checks it moved the file it judged before
 * deleting it. A live claim moved by mistake (its owner replaced the dead one
 * between our judgement and our rename) is linked back. Throws when the
 * filesystem refuses the claim, which no other waiter will mend.
 */
function takeBreakClaim(claim: string): string | null {
  const stamp = newStamp();
  const create = (): boolean => {
    const refused = createStamped(claim, stamp);
    if (refused && refused.code !== "EEXIST") throw refused;
    return !refused;
  };
  if (create()) return stamp;
  const seen = fileIdentity(claim);
  if (!seen) return create() ? stamp : null; // released since our attempt
  let owner: { pid?: number } = {};
  try {
    owner = JSON.parse(seen.text);
  } catch {
    /* mid-write, or a corpse: its age decides */
  }
  const ownerAlive = typeof owner.pid === "number" ? isPidAlive(owner.pid) : seen.ageMs < HOLDER_STAMP_GRACE_MS;
  if (ownerAlive && seen.ageMs < BREAK_CLAIM_STALE_MS) return null;
  const grave = `${claim}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(claim, grave);
  } catch {
    return null; // another waiter cleared it first
  }
  if (fileIdentity(grave)?.id !== seen.id) {
    try {
      fs.linkSync(grave, claim);
    } catch {
      /* a newer claim is already there */
    }
    fs.rmSync(grave, { force: true });
    return null;
  }
  fs.rmSync(grave, { force: true });
  return create() ? stamp : null;
}

/**
 * Remove `lockFile` if its holder is gone. True when the caller should try to
 * create the lock again at once; false when the lock turned out to be held, or
 * another waiter is reclaiming it, and the caller should wait its turn.
 *
 * The judgement a waiter made before calling this proves nothing by the time
 * it acts: another waiter may have reclaimed the same corpse and created its
 * own lock at this path in between, and an unlink here would delete that live
 * lock and leave two holders. So the judgement is made again under the claim,
 * which only one waiter holds at a time. Nothing but a claim holder removes a
 * lock it does not own.
 *
 * One change can still slip in under the claim: a holder that is alive but
 * past `staleMs` releases its own lock, and a newcomer creates one, between
 * the judgement and the removal. So the removal is a rename followed by a
 * check that the file moved is the file judged; a newcomer's lock moved by
 * mistake is linked back.
 */
function breakStaleLock(lockFile: string, staleMs: number): boolean {
  const claim = `${lockFile}.break`;
  const stamp = takeBreakClaim(claim);
  if (!stamp) return false;
  const grave = `${claim}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    const judged = fileIdentity(lockFile);
    if (!judged) return !fs.existsSync(lockFile); // released meanwhile: free to take
    if (lockHolder(lockFile, staleMs) !== "stale") return false;
    try {
      fs.renameSync(lockFile, grave);
    } catch {
      return !fs.existsSync(lockFile); // its holder released it first
    }
    if (fileIdentity(grave)?.id === judged.id) return true;
    try {
      fs.linkSync(grave, lockFile);
    } catch {
      /* a newer lock is already there */
    }
    return false;
  } finally {
    fs.rmSync(grave, { force: true });
    removeIfOurs(claim, stamp);
  }
}

/** Why a wait for a lock ended without it: another process has it ("held", or "young" while its stamp is unwritten), a
 *  dead holder's file was not cleared in time ("stale"), it was free but others took it first each time ("gone"), or the
 *  filesystem refuses the file ("refused"), the one that waiting longer cannot mend. */
export class LockWaitError extends Error {
  constructor(message: string, readonly state: "held" | "stale" | "young" | "gone" | "refused") {
    super(message);
  }
}

function waitError(holder: Holder | NodeJS.ErrnoException, lockFile: string, waitedMs: number, describe?: string): LockWaitError {
  const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
  const what = describe ? `another \`${describe}\`` : "another process";
  const waited = `gave up after waiting ${secs(waitedMs)}`;
  if (holder instanceof Error) return new LockWaitError(`${lockFile} cannot be created: ${holder.message}`, "refused");
  if (holder === "young") return new LockWaitError(`${what} was still taking ${lockFile} (its holder stamp is not written yet); ${waited}. If it is stuck, remove ${lockFile}`, holder);
  if (holder === "gone") return new LockWaitError(`${lockFile} is free now, but other processes took it first each time this one tried; ${waited}`, holder);
  if (holder === "stale") return new LockWaitError(`${lockFile} was left by a holder that is gone, and could not be reclaimed because another process is reclaiming it; ${waited}. If it is stuck, remove ${lockFile} and ${lockFile}.break`, holder);
  return new LockWaitError(`${what} (pid ${holder.pid}) has held ${lockFile} for ${secs(Date.now() - holder.at)}; ${waited}. If it is stuck, remove ${lockFile}`, "held");
}

/** How long the filesystem may keep refusing a lock file before the wait ends. Past a blip (Windows refuses a name whose
 *  delete is still pending), and far short of a wait that no holder's release could end. */
const REFUSED_GRACE_MS = 2_000;

/**
 * One waiter's tries at `lockFile`. Each returns "taken", "again" (try at
 * once: the lock was just released or reclaimed), or the holder to sleep
 * behind, and throws LockWaitError once the wait is over.
 * `outwaitYoung` waits for a stamp mid-write past the deadline too: it is
 * written, or old enough to reclaim, within HOLDER_STAMP_GRACE_MS, and a
 * caller that waits for nobody (waitMs 0) still learns who holds the lock.
 */
function lockTries(lockFile: string, waitMs: number, staleMs: number, describe?: string, outwaitYoung = false): (stamp: string) => "taken" | "again" | Holder | Error {
  const began = Date.now();
  let sawGone = false;
  let refusedSince: number | null = null;
  return (stamp) => {
    const failed = createStamped(lockFile, stamp);
    if (!failed) return "taken";
    let holder: Holder | NodeJS.ErrnoException = failed;
    if (failed.code === "EEXIST") {
      holder = lockHolder(lockFile, staleMs);
      // Released since our create failed: take it at once, even at the deadline. Twice running, others are winning it.
      const justFreed = holder === "gone" && !sawGone;
      sawGone = holder === "gone";
      if (justFreed) return "again";
      if (holder === "stale") {
        try {
          if (breakStaleLock(lockFile, staleMs)) return "again";
        } catch (err) {
          holder = err as NodeJS.ErrnoException;
        }
      }
    }
    if (holder === "young" && outwaitYoung) return holder;
    const now = Date.now();
    refusedSince = holder instanceof Error ? refusedSince ?? now : null;
    if (now - began >= waitMs || (refusedSince !== null && now - refusedSince >= REFUSED_GRACE_MS)) throw waitError(holder, lockFile, now - began, describe);
    return holder;
  };
}

/**
 * Run `fn` holding `lockFile`, synchronously: for read-modify-write of a small
 * state file that several CLI processes update at once, where the critical
 * section is a few syscalls and the callers are synchronous. Same reclaim
 * rules as acquireFileLock; the release is in `finally`, and a holder killed
 * mid-section loses the lock to the staleness bound.
 */
export function withFileLockSync<T>(lockFile: string, fn: () => T, opts: { waitMs?: number; staleMs?: number } = {}): T {
  const waitMs = opts.waitMs ?? 10_000;
  const staleMs = opts.staleMs ?? 10_000;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const tryLock = lockTries(lockFile, waitMs, staleMs);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let stamp: string;
  for (;;) {
    stamp = newStamp();
    const got = tryLock(stamp);
    if (got === "taken") break;
    if (got !== "again") Atomics.wait(pause, 0, 0, 5);
  }
  try {
    return fn();
  } finally {
    removeIfOurs(lockFile, stamp);
  }
}

/** A lock taken by tryFileLockSync. */
export interface HeldFileLock {
  release(): void;
  /** Make `pid`, a child that does the guarded work, the holder: the lock is free once it exits, with no release. A
   *  hand-over that cannot be written releases the lock. */
  handTo(pid: number): void;
}

/**
 * Take `lockFile` now or not at all: null when another process has it or is taking it. For work that someone else is
 * already doing, or that a later pass will do. Same reclaim rules as acquireFileLock. Throws when the filesystem
 * refuses the file. A holder that dies without releasing loses the lock as a dead pid.
 */
export function tryFileLockSync(lockFile: string, opts: { staleMs: number }): HeldFileLock | null {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const tryLock = lockTries(lockFile, 0, opts.staleMs);
  const stamp = newStamp();
  try {
    while (tryLock(stamp) !== "taken") { /* just released or reclaimed: free to take */ }
  } catch (err) {
    if (err instanceof LockWaitError && err.state !== "refused") return null;
    throw err;
  }
  return {
    release: () => removeIfOurs(lockFile, stamp),
    handTo: (pid) => {
      const next = `${lockFile}.${process.pid}.next`;
      try {
        if (fs.readFileSync(lockFile, "utf-8") !== stamp) return;
        // Renamed over, so no one reads a half-written holder.
        fs.writeFileSync(next, newStamp({ pid }), { mode: 0o600 });
        fs.renameSync(next, lockFile);
      } catch {
        // A full disk refused the new holder. Free is the safe answer: kept, the lock would name this process, which may
        // live on for days with no work running.
        removeIfOurs(lockFile, stamp);
        fs.rmSync(next, { force: true });
      }
    },
  };
}

export interface FileLockOptions {
  /** How long to queue behind another holder before giving up. */
  waitMs?: number;
  /** A holder older than this is presumed dead (SIGKILL leaves no release). */
  staleMs?: number;
  /** Called once when this process starts queueing, so a blocked command can
   *  say so — silence reads as hung, and an agent's answer to hung is to kill
   *  and retry, the exact reflex a lock exists to prevent. */
  onWait?: (holderPid: number) => void;
  /** Names the lock in the timeout error, e.g. "cast browser start". */
  describe?: string;
  /** What the holder is doing, stamped beside its pid so a listing can say. */
  what?: string;
  /** false: no release-and-re-raise on SIGINT/SIGTERM/SIGHUP, for a holder whose own handlers must run first (a flow
   *  runner reports its run stopped before it exits). The release then rides `exit` and the caller's own release. */
  signals?: boolean;
  /** The slot waiter's ticket this lock ends (acquireFileSlot), stamped so a racer still seeing the ticket counts its
   *  holder once, as a holder, and not also as a waiter ahead of it. */
  ticket?: string;
  /** When this process started (processStartOf), for a lock with no staleness bound: its pid alone would keep it held
   *  for as long as whichever process the OS gave that pid next. */
  started?: string;
}

/** Take `lockFile` exclusively. Resolves to the release function. */
export async function acquireFileLock(lockFile: string, opts: FileLockOptions = {}): Promise<() => void> {
  const waitMs = opts.waitMs ?? 75_000;
  const staleMs = opts.staleMs ?? 90_000;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const tryLock = lockTries(lockFile, waitMs, staleMs, opts.describe, true);
  let announced = false;
  let stamp: string;
  for (;;) {
    stamp = newStamp({ ...(opts.what ? { what: opts.what } : {}), ...(opts.ticket ? { ticket: opts.ticket } : {}), ...(opts.started ? { started: opts.started } : {}) });
    const got = tryLock(stamp);
    if (got === "taken") break;
    if (got === "again") continue;
    const held = typeof got === "object" && !(got instanceof Error) ? got : null;
    if (held && !announced) {
      announced = true;
      opts.onWait?.(held.pid);
    }
    // Anything but a live holder changes within moments: a stamp mid-write, a reclaim, a race for a free lock.
    await sleep(held ? 300 : 20);
  }
  const release = () => removeIfOurs(lockFile, stamp);
  process.once("exit", release);
  const signals: NodeJS.Signals[] = opts.signals === false ? [] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (sig: NodeJS.Signals) => {
    release();
    cleanup();
    process.kill(process.pid, sig);
  };
  const handlers = signals.map((sig) => {
    const h = () => onSignal(sig);
    process.once(sig, h);
    return [sig, h] as const;
  });
  // bun-types narrows removeListener past Node's signal overloads; the
  // EventEmitter surface is what both runtimes actually implement.
  const emitter = process as NodeJS.EventEmitter;
  const cleanup = () => {
    emitter.removeListener("exit", release);
    for (const [sig, h] of handlers) emitter.removeListener(sig, h);
  };
  return () => {
    cleanup();
    release();
  };
}

/** `ticket`, on a holder: the waiting ticket its lock ended (FileLockOptions.ticket). */
export type SlotEntry = { pid: number; at: number; what?: string; ticket?: string };

/** Where a waiter stands before its arrival counts: ahead of every waiter of a lower rank. */
export const SLOT_RANK = { usual: 0, ahead: 1, first: 2 } as const;
export type SlotRank = (typeof SLOT_RANK)[keyof typeof SLOT_RANK];
type Ticket = Partial<SlotEntry> & { arrived?: number; rank?: number; priority?: boolean };
/** A ticket's rank; `priority` is how an older cast, waiting beside this one, says it stands ahead. */
const rankOf = (t: Ticket): number => (typeof t.rank === "number" ? t.rank : t.priority ? SLOT_RANK.ahead : SLOT_RANK.usual);

/** A waiter refreshes its ticket on every try, so a ticket older than this was left by one that died. Its pid alone
 *  cannot say so: the OS hands a dead waiter's pid to another process, and that ticket then stood ahead of every
 *  newcomer for hours. */
export const TICKET_STALE_MS = 30_000;

const ticketFresh = (file: string, now = Date.now()): boolean => {
  try {
    return now - fs.statSync(file).mtimeMs < TICKET_STALE_MS;
  } catch {
    return false;
  }
};

const liveEntries = (files: string[], read: (f: string) => unknown, fresh: (f: string) => boolean = () => true): SlotEntry[] =>
  files.flatMap((f) => {
    try {
      const e = read(f) as Partial<SlotEntry>;
      return typeof e.pid === "number" && isPidAlive(e.pid) && !pidReused(e.pid, (e as { started?: unknown }).started) && fresh(f) ? [{ pid: e.pid, at: Number(e.at) || 0, ...(e.what ? { what: String(e.what) } : {}), ...(e.ticket ? { ticket: String(e.ticket) } : {}) }] : [];
    } catch {
      return [];
    }
  });

/** Who holds the slots in `dir`, and who waits for one, oldest first. */
export function listFileSlots(dir: string): { holding: SlotEntry[]; waiting: SlotEntry[] } {
  const json = (f: string) => JSON.parse(fs.readFileSync(f, "utf-8"));
  const files = (d: string, match: RegExp) => {
    try { return fs.readdirSync(d).filter((f) => match.test(f)).map((f) => path.join(d, f)); } catch { return []; }
  };
  const byAge = (a: SlotEntry, b: SlotEntry) => a.at - b.at;
  return {
    holding: liveEntries(files(dir, /^slot-\d+\.lock$/), json).sort(byAge),
    waiting: liveEntries(files(path.join(dir, "waiting"), /\.json$/), json, (f) => ticketFresh(f)).sort(byAge),
  };
}

/** When a waiter arrived, to the microsecond, comparable across processes: `at` alone ties for two arrivals in one ms. */
const arrivalNow = (): number => performance.timeOrigin + performance.now();

/** The tickets of live waiters in `waitingDir` that stand ahead of `ticket`: those of a higher rank, and of its own
 *  rank those that came before it (arrival, then file name). */
function waitersAhead(waitingDir: string, ticket: string, arrived: number, rank: number): string[] {
  const mine = path.basename(ticket);
  let names: string[] = [];
  try { names = fs.readdirSync(waitingDir).filter((f) => f.endsWith(".json") && f !== mine); } catch { return []; }
  return names.filter((name) => {
    try {
      const e = JSON.parse(fs.readFileSync(path.join(waitingDir, name), "utf-8")) as Ticket;
      const theirs = Number(e.arrived ?? e.at) || 0;
      const before = rankOf(e) !== rank ? rankOf(e) > rank : theirs < arrived || (theirs === arrived && name < mine);
      return before && typeof e.pid === "number" && isPidAlive(e.pid) && ticketFresh(path.join(waitingDir, name));
    } catch {
      return false; // gone, or mid-write: a ticket is written before its owner's first try, so it is not ahead yet
    }
  });
}

/**
 * Take one of `slots` interchangeable locks in `dir`, queueing until one frees:
 * a machine-wide cap on how many of something run at once. A slot is held for
 * as long as its holder lives (no staleness bound, since the work it guards
 * may run for an hour); a holder that died frees it on the next try. Every
 * caller leaves a ticket in `dir/waiting` before its first try, so a listing
 * shows the queue and waiters start in the order they came: a caller tries
 * only while fewer live waiters are ahead of it than there are free places.
 */
export async function acquireFileSlot(
  dir: string,
  /** How many places; asked before every try when a function, for a wait that outlasts a change of the cap. */
  slots: number | (() => number),
  opts: {
    waitMs?: number; onWait?: () => void; describe?: string; what?: string; signals?: boolean;
    /** How many of the slots the machine can hold now (fewer when memory is short), asked before every try: a place
     *  is taken only while fewer than that are held, and only among the first that many, so racers cannot overshoot. */
    room?: () => number;
    /** Asked before every try: true gives the wait up (the run it was for ended). */
    stop?: () => boolean;
    /** How long a waiter sleeps between tries (default 1 s). */
    pollMs?: number;
    /** Where this waiter stands (SLOT_RANK, default usual), asked before every try: it can be moved up while it waits. */
    rank?: () => SlotRank;
    /** After every try that found no place: how many live waiters stand ahead of this one. */
    onAhead?: (ahead: number) => void;
  } = {},
): Promise<() => void> {
  const deadline = Date.now() + (opts.waitMs ?? Number.POSITIVE_INFINITY);
  const waitingDir = path.join(dir, "waiting");
  const ticket = path.join(waitingDir, `${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
  const arrived = arrivalNow();
  const leave = () => fs.rmSync(ticket, { force: true });
  let rank: SlotRank = opts.rank?.() ?? SLOT_RANK.usual;
  const at = Date.now();
  // Renamed over, so a waiter that reads it while this one moves up finds a whole ticket. `priority` is for an older cast.
  const writeTicket = () => {
    const next = `${ticket}.next`;
    fs.writeFileSync(next, JSON.stringify({ pid: process.pid, at, arrived, rank, ...(opts.what ? { what: opts.what } : {}), ...(rank > SLOT_RANK.usual ? { priority: true } : {}) }), { mode: 0o600 });
    fs.renameSync(next, ticket);
  };
  const started = processStartOf(process.pid) ?? undefined;
  let announced = false;
  try {
    fs.mkdirSync(waitingDir, { recursive: true, mode: 0o700 });
    writeTicket();
    process.once("exit", leave);
    for (;;) {
      if (opts.stop?.()) throw new Error(`the wait for ${opts.describe ?? "a slot"} was given up`);
      try {
        const now = new Date();
        fs.utimesSync(ticket, now, now);
      } catch {
        /* a ticket that cannot be stamped reads as gone to others, never as ahead */
      }
      const wanted = opts.rank?.() ?? rank;
      if (wanted !== rank) {
        rank = wanted;
        writeTicket();
      }
      const places = typeof slots === "function" ? slots() : slots;
      const room = Math.min(places, opts.room?.() ?? places);
      // The queue first, then the holders, each counted once: a waiter whose lock names a ticket read here is a holder,
      // and one that took its place between the reads still shows in one of them (its ticket goes only after its lock).
      const ahead = waitersAhead(waitingDir, ticket, arrived, rank);
      const holding = listFileSlots(dir).holding;
      const free = room - holding.length;
      const open = free > 0 && ahead.filter((t) => !holding.some((h) => h.ticket === t)).length < free ? room : 0;
      for (let i = 0; i < open; i++) {
        try {
          return await acquireFileLock(path.join(dir, `slot-${i}.lock`), { waitMs: 0, staleMs: Number.POSITIVE_INFINITY, describe: opts.describe, what: opts.what, signals: opts.signals, ticket: path.basename(ticket), started });
        } catch {
          /* held by a live process */
        }
      }
      if (Date.now() > deadline) throw new Error(`all ${places} ${opts.describe ?? "slots"} are taken; try again later`);
      if (!announced) {
        announced = true;
        opts.onWait?.();
      }
      opts.onAhead?.(ahead.filter((t) => !holding.some((h) => h.ticket === t)).length);
      await sleep(opts.pollMs ?? 1_000);
    }
  } finally {
    leave();
    (process as NodeJS.EventEmitter).removeListener("exit", leave);
  }
}
