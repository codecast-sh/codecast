import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { atomicWriteFile } from "../atomicWrite.js";
import { spawnSync } from "../proc.js";
import { listStates, readState, writeState, type PersistedWorkspaceState } from "./contract.js";
import { defaultConfigDir } from "../config/configDir.js";

export interface PortReservation {
  repoRoot: string;
  workspace: PersistedWorkspaceState;
}

/** A record judged stale outside the lock: the judgment holds inside it only while the record is unchanged. */
export type StaleJudgments = Map<string, { updatedAt: string; reason: string }>;

const judgmentKey = (repoRoot: string, name: string) => `${repoRoot}\0${name}`;

/** Whether a reservation is held by something in flight, whatever its tree or branch look like. */
function inFlight({ repoRoot, workspace }: PortReservation): boolean {
  return workspace.state === "creating" || workspace.state === "destroying" ||
    fs.existsSync(workspaceOperationFile(repoRoot, workspace.name)) ||
    (fs.existsSync(workspace.path) && fs.realpathSync(workspace.path) === fs.realpathSync(repoRoot));
}

/**
 * Which reservations' worktree or branch is gone, judged WITHOUT the reservation lock: it runs `git for-each-ref` in
 * every repository that holds one, and on a loaded host each took seconds, so judging them under the lock kept every
 * other worktree on the machine waiting (ct-111636). partitionReservations, under the lock, trusts a judgment only for
 * a record still as it was read here.
 */
export function judgeStaleReservations(reservations: PortReservation[]): StaleJudgments {
  const judged: StaleJudgments = new Map();
  const branches = new Map<string, Set<string> | null>();
  for (const reservation of reservations) {
    const { repoRoot, workspace } = reservation;
    if (inFlight(reservation)) continue;
    let reason: string | undefined;
    if (!fs.existsSync(workspace.path)) reason = "worktree missing";
    else if (workspace.branch) {
      if (!branches.has(repoRoot)) {
        const result = spawnSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], {
          cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        });
        branches.set(repoRoot, result.status === 0 ? new Set(result.stdout.trim().split("\n")) : null);
      }
      const known = branches.get(repoRoot);
      if (known && !known.has(workspace.branch)) reason = "branch gone";
    }
    if (reason) judged.set(judgmentKey(repoRoot, workspace.name), { updatedAt: workspace.updatedAt, reason });
  }
  return judged;
}

/**
 * The reservations that still hold their ports, and the ones that do not. Cheap enough for the reservation lock: only
 * file checks. A record whose branch is gone counts as stale only when judgeStaleReservations said so of it unchanged;
 * without a judgment (a record made since) it holds its ports, which never hands one port out twice.
 */
export function partitionReservations(reservations: PortReservation[], judged: StaleJudgments = new Map()): {
  live: PortReservation[];
  stale: Array<{ reservation: PortReservation; reason: string }>;
} {
  const live: PortReservation[] = [];
  const stale: Array<{ reservation: PortReservation; reason: string }> = [];
  for (const reservation of reservations) {
    const { repoRoot, workspace } = reservation;
    if (inFlight(reservation)) {
      live.push(reservation);
      continue;
    }
    const prior = judged.get(judgmentKey(repoRoot, workspace.name));
    const reason = !fs.existsSync(workspace.path) ? "worktree missing"
      : prior && prior.updatedAt === workspace.updatedAt ? prior.reason
      : undefined;
    if (reason) stale.push({ reservation, reason });
    else live.push(reservation);
  }
  return { live, stale };
}

/**
 * The one-line notice for stale reservations not named before, each marked as named so the next acquire, in any repo,
 * does not repeat it (ct-102049: every acquire listed the same 177 dead workspaces). The record is kept, since `cast ws
 * ls` and `cast ws destroy` in its repo still need it; one that changed since it was read is left alone.
 */
export function noteReclaimed(stale: Array<{ reservation: PortReservation }>): string | undefined {
  const fresh = stale.filter(({ reservation }) => !reservation.workspace.portsReclaimedAt);
  if (fresh.length === 0) return undefined;
  const at = new Date().toISOString();
  const perRepo = new Map<string, number>();
  for (const { reservation: { repoRoot, workspace } } of fresh) {
    perRepo.set(repoRoot, (perRepo.get(repoRoot) ?? 0) + 1);
    try {
      if (readState(repoRoot, workspace.name)?.updatedAt === workspace.updatedAt) writeState(repoRoot, { ...workspace, portsReclaimedAt: at });
    } catch {}
  }
  const where = [...perRepo].map(([repoRoot, count]) => `${count} in ${repoRoot}`).join(", ");
  return `reclaimed ${fresh.length} port slot(s) from workspaces whose worktree or branch is gone (${where}; \`cast ws ls\` there lists them)`;
}

export function workspaceOperationFile(root: string, name: string): string {
  const key = createHash("sha256").update(JSON.stringify([root, name])).digest("hex");
  return path.join(defaultConfigDir(), "workspace-ports", "operations", `${key}.json`);
}

interface ReservationLockOwner {
  pid: number;
  /** The owner's process group, which whatever it starts joins: how a successor finds what outlived it. A lock without
   *  one (written by an older cast, or when ps did not answer) is never reclaimed. */
  pgid?: number;
  /** When the owner started, as `ps lstart` says: with the pid, an identity a reused pid cannot fake. */
  started?: string;
  token: string;
  acquired_at: string;
}

/** A process's group and start time as `ps` reports them; empty when ps does not answer. */
function psIdentity(pid: number): { pgid?: number; started?: string } {
  // lstart is printed in the caller's locale and timezone: fixed, so every process that compares it reads one form.
  const r = spawnSync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  const m = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(String(r.stdout ?? ""));
  const pgid = Number(m?.[1]);
  return m && Number.isSafeInteger(pgid) && pgid > 0 ? { pgid, started: m[2].replace(/\s+/g, " ") } : {};
}

let ownIdentity: { pgid?: number; started?: string } | undefined;

/** Whether the lock owner's pid is dead; a negative pid asks whether a process group has no member left. */
function pidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Whether a live pid now names another process than the one that started at `started` (the owner died and the pid
 *  was handed out again). A `ps` that answers nothing proves nothing: only a different start time counts. */
function pidReused(pid: number, started: string): boolean {
  const now = psIdentity(pid).started;
  return !!now && now !== started;
}

/**
 * Whether anything a dead lock owner started may still be running. Its children keep its process group when it dies,
 * though their parent link goes elsewhere. An owner that led its group (a station, the daemon, a command from a shell)
 * left something behind exactly when that group still has a member. One that ran inside another's group shares it
 * with the living, so any orphan in it counts as its: on macOS an orphan is a member launchd (pid 1) adopted, other
 * than the leader. Elsewhere a subreaper may adopt it instead (Linux's prctl PR_SET_CHILD_SUBREAPER, systemd user
 * managers), so an orphan cannot be told from a sibling and the answer is unknown. Unknown counts as left behind.
 */
function ownerLeftProcesses(holder: { pid: number; pgid: number }): boolean {
  const group = holder.pgid;
  if (group === holder.pid) return !pidDead(-group);
  if (process.platform !== "darwin") return true;
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  if (ps.status !== 0) return true;
  return String(ps.stdout).split("\n").some((line) => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    return pgid === group && ppid === 1 && pid !== group;
  });
}

/** Remove a dead owner's lock, once: under a takeover claim (one waiter at a time), and only while the lock still holds
 *  what was judged dead, so a lock another waiter took meanwhile is never removed. A claim its maker abandoned is
 *  cleared once old. */
function reclaimReservationLock(file: string, judged: string): void {
  const claim = `${file}.takeover`;
  try {
    fs.mkdirSync(claim);
  } catch {
    try { if (Date.now() - fs.statSync(claim).mtimeMs > 30_000) fs.rmSync(claim, { recursive: true, force: true }); } catch {}
    return;
  }
  try {
    let now: string | undefined;
    try { now = fs.readFileSync(file, "utf8"); } catch {}
    if (now === judged) fs.unlinkSync(file);
  } finally {
    fs.rmSync(claim, { recursive: true, force: true });
  }
}

function parseReservationLock(text: string): Partial<ReservationLockOwner> & { pid: number } | undefined {
  try {
    const owner = JSON.parse(text);
    const validToken = typeof owner?.token === "string" && owner.token.length > 0;
    const legacy = owner?.token === undefined && typeof owner?.acquired_at === "string" && Number.isFinite(Date.parse(owner.acquired_at));
    const validGroup = owner?.pgid === undefined || (Number.isSafeInteger(owner.pgid) && owner.pgid > 0);
    const validStart = owner?.started === undefined || (typeof owner.started === "string" && owner.started.length > 0);
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && validGroup && validStart && (validToken || legacy)) return owner;
  } catch {
    return undefined;
  }
}

function readReservationLock(file: string): Partial<ReservationLockOwner> & { pid: number } | undefined {
  try {
    return parseReservationLock(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function tryReservationLock(file: string, owner: ReservationLockOwner): boolean {
  const temp = `${file}.${owner.token}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(temp, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** How long a dead owner's operation holds its workspace when what it left cannot be counted: it ran inside another
 *  process's group that still has members, or an older cast recorded no group. Nothing an operation starts (a `git worktree add`, a setup
 *  install) runs on for an hour after the operation began. */
const UNCOUNTED_OPERATION_HOLD_MS = 60 * 60_000;

/**
 * Whether a dead owner's operation may still have something running, so its file must stay. A group it led is counted
 * (ownerLeftProcesses), and so is one it may have led when an older cast recorded none. Another process's group with
 * no member left frees the file at once; otherwise the file holds for UNCOUNTED_OPERATION_HOLD_MS from when the
 * operation began. Killed operations used to hold their workspace for good:
 * on Dec 1 union-line-2 kept 238 such files, each failing every acquire, heal and destroy of its name with
 * "interrupted operation" until a person removed it.
 */
function operationMayStillRun(holder: { pid: number; pgid?: number }, file: string): boolean {
  const led = holder.pgid ?? holder.pid;
  if (led === holder.pid && ownerLeftProcesses({ pid: holder.pid, pgid: led })) return true;
  if (holder.pgid === holder.pid) return false;
  // A group with no member left runs nothing the operation started in it: a `timeout 120 cast ws acquire` killed by
  // its timeout ran inside timeout's group, and that name stayed refused for an hour after the whole group was gone.
  if (holder.pgid !== undefined && pidDead(-holder.pgid)) return false;
  try {
    return Date.now() - fs.statSync(file).mtimeMs < UNCOUNTED_OPERATION_HOLD_MS;
  } catch {
    return true;
  }
}

export async function withWorkspaceOperation<T>(repoRoot: string, name: string, fn: () => Promise<T>): Promise<T> {
  const root = fs.realpathSync(repoRoot);
  const file = workspaceOperationFile(root, name);
  const directory = path.dirname(file);
  const token = randomUUID();
  await withPortReservations(root, async () => {
    if (fs.existsSync(file)) {
      const holder = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Number.isInteger(holder.pid) || holder.pid <= 0) throw new Error(`workspace '${name}' has an invalid operation owner`);
      // An owner whose pid now names a process started at another time is gone, as with the reservation lock.
      const gone = pidDead(holder.pid) || (typeof holder.started === "string" && pidReused(holder.pid, holder.started));
      if (!gone) throw new Error(`workspace '${name}' has an operation in progress (pid ${holder.pid})`);
      const pgid = Number.isSafeInteger(holder.pgid) && holder.pgid > 0 ? holder.pgid as number : undefined;
      if (operationMayStillRun({ pid: holder.pid, pgid }, file)) {
        throw new Error(`workspace '${name}' has an interrupted operation; inspect remaining child processes before removing ${file}`);
      }
      fs.unlinkSync(file);
    }
    fs.mkdirSync(directory, { recursive: true });
    // Its group and start time, as the reservation lock records them, so a successor can tell what a killed one left.
    atomicWriteFile(file, JSON.stringify({ pid: process.pid, ...ownIdentity, token }));
  });
  try {
    return await fn();
  } finally {
    await withPortReservations(root, async () => {
      if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).token === token) fs.unlinkSync(file);
    });
  }
}

/** Every local workspace record on this machine that may hold ports: the known repositories' and `repoRoot`'s. A read
 *  outside the lock is a snapshot, good for judging (judgeStaleReservations), never for handing out a port. */
export function readReservations(repoRoot: string): PortReservation[] {
  const root = fs.realpathSync(repoRoot);
  const file = path.join(defaultConfigDir(), "workspace-ports", "repositories.json");
  const known: string[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  return [...new Set([...known, root])].flatMap((repo) =>
    listStates(repo)
      .filter((workspace) => !workspace.manifest.backend || workspace.manifest.backend === "local")
      .map((workspace) => ({ repoRoot: repo, workspace })),
  );
}

/** How long a lock whose owner cannot be read (unreadable, or a legacy lock) may stay before a waiter gives up on it. */
const HOLD_LIMIT_MS = 30_000;
/** How long a waiter waits in all, however often the lock changes hands. A live owner is waited on this long: every
 *  holder only reads records and picks ports, but on a disk-bound host that read took past 30s, and a waiter that gave
 *  up on a live, working owner failed its change run (Dec 15, pid 48368). A dead owner is reclaimed at once instead. */
const WAIT_LIMIT_MS = 10 * 60_000;

export async function withPortReservations<T>(
  repoRoot: string,
  fn: (reservations: PortReservation[]) => Promise<T>,
): Promise<T> {
  const root = fs.realpathSync(repoRoot);
  return withReservationLock(async directory => {
    const file = path.join(directory, "repositories.json");
    const reservations = readReservations(root);
    const roots = [...new Set([...reservations.map((reservation) => reservation.repoRoot), root])];
    atomicWriteFile(file, JSON.stringify(roots));
    const result = await fn(reservations);
    atomicWriteFile(file, JSON.stringify(roots.filter((repo) => listStates(repo).length > 0)));
    return result;
  });
}

/** Run a short synchronous operation while no acquire, setup or destroy can start on this name.
 * Like withWorkspaceOperation, but without reading or changing the host's port inventory. */
export async function whileWorkspaceIdle(root: string, name: string, fn: () => void): Promise<void> {
  await withReservationLock(async () => {
    if (!fs.existsSync(workspaceOperationFile(root, name))) fn();
  });
}

async function withReservationLock<T>(fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = path.join(defaultConfigDir(), "workspace-ports");
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, ".codecast-capability.lock");
  ownIdentity ??= psIdentity(process.pid);
  const owner = { pid: process.pid, ...ownIdentity, token: randomUUID(), acquired_at: new Date().toISOString() };
  // A wait times out on the queue ahead only after WAIT_LIMIT_MS: on a busy host a dozen setups take turns, and a total
  // of 30s failed change runs while the lock changed hands normally (ct-111636). A live owner is waited on, however
  // long it holds; a dead one is reclaimed; one that names no owner is given HOLD_LIMIT_MS.
  const waitStarted = Date.now();
  let seen: string | undefined;
  let seenSince = waitStarted;
  // The lock whose owner's start time was last compared: ps runs once per owner, not on every poll.
  let compared: string | undefined;
  while (!tryReservationLock(lock, owner)) {
    let judged: string | undefined;
    try { judged = fs.readFileSync(lock, "utf8"); } catch {}
    if (judged !== undefined && judged !== seen) {
      if (seen !== undefined) seenSince = Date.now();
      seen = judged;
    }
    const holder = judged === undefined ? undefined : parseReservationLock(judged);
    if (holder) {
      let gone = pidDead(holder.pid);
      if (!gone && holder.started && judged !== compared) {
        compared = judged;
        gone = pidReused(holder.pid, holder.started);
      }
      if (gone) {
        // A crash leaves its lock behind; it holds every worktree on the machine until removed, so it is removed
        // here when the owner named its group and nothing it started may still be writing what the lock guards.
        if (holder.pgid === undefined || ownerLeftProcesses({ pid: holder.pid, pgid: holder.pgid })) {
          throw new Error(`Workspace port reservations have an interrupted owner (pid ${holder.pid}); inspect remaining child processes before manually removing ${lock}`);
        }
        reclaimReservationLock(lock, judged!);
      }
    }
    const now = Date.now();
    // A lock released between the take and this read names no owner either; only one still there counts as stuck.
    const stuck = judged !== undefined && !holder && now - seenSince >= HOLD_LIMIT_MS;
    if (stuck || now - waitStarted >= WAIT_LIMIT_MS) {
      const why = stuck ? `held ${Math.round((now - seenSince) / 1000)}s by an owner it does not name` : `waited ${Math.round((now - waitStarted) / 1000)}s in turn`;
      throw new Error(`Timed out waiting for workspace port reservations (${holder ? `pid ${holder.pid}` : "unreadable owner"}, ${why}); inspect ${lock} before manual recovery`);
    }
    await sleep(25);
  }

  try {
    return await fn(directory);
  } finally {
    if (readReservationLock(lock)?.token === owner.token) fs.unlinkSync(lock);
  }
}
