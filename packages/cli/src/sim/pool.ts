/**
 * The simulator pool: which simulators agents share on this machine, and who
 * holds each one.
 *
 * A lock is a directory `<lockDir>/<udid>.lock` holding `pid` (the owner),
 * `since` (epoch seconds) and, when known, `session` (the agent session). The
 * format is the one the old /usr/local/bin/sim-* scripts wrote, so a lock taken
 * by either side is honoured by the other. The owner is the longest-lived
 * process behind the caller (the agent, not the shell that ran the command),
 * so a lock lives as long as the session and turns STALE when it exits; a stale
 * lock is free to take.
 *
 * The pool itself is `$SIM_POOL` (colon-separated `UDID` or `UDID=Name`), else
 * `~/.codecast/sim/pool.json`, else empty; `ensurePool` (sim/simctl.ts) creates
 * codecast-owned devices the first time a machine with none acquires one.
 * Named devices share these locks but keep their identity in `device.json`
 * inside the lock, never in the pool. Pool watch/reap must not discover them.
 */

import { isPidAlive } from "../pidAlive.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { sessionIdFromEnv } from "../sessionIdentity.js";
import { withFileLockSync } from "../lockFile.js";

export interface PoolDevice {
  udid: string;
  name: string;
}

export type LockState = "free" | "held" | "stale";

export interface PoolEntry extends PoolDevice {
  index: number;
  mode?: "pool" | "named";
  state: LockState;
  pid?: number;
  /** The owner's program name (claude, codex, bash…), when it is alive. */
  owner?: string;
  session?: string;
  since?: number;
}

export function lockDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SIM_LOCK_DIR || "/tmp/sim-locks";
}

export function poolFile(home: string = process.env.HOME || os.homedir()): string {
  return path.join(home, ".codecast", "sim", "pool.json");
}

export function parsePoolEnv(value: string): PoolDevice[] {
  return value.split(":").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const eq = entry.indexOf("=");
    return eq < 0 ? { udid: entry, name: entry } : { udid: entry.slice(0, eq), name: entry.slice(eq + 1) };
  });
}

export function readPool(env: NodeJS.ProcessEnv = process.env): PoolDevice[] {
  if (env.SIM_POOL) return parsePoolEnv(env.SIM_POOL);
  try {
    const raw = JSON.parse(fs.readFileSync(poolFile(env.HOME || os.homedir()), "utf-8"));
    const devices = Array.isArray(raw?.devices) ? raw.devices : [];
    return devices.filter((d: any) => typeof d?.udid === "string").map((d: any) => ({ udid: d.udid, name: typeof d.name === "string" ? d.name : d.udid }));
  } catch {
    return [];
  }
}

/** UIDeviceOrientation: 1 portrait, 2 upside down, 3 landscape left, 4 landscape right. */
export type SimOrientation = 1 | 2 | 3 | 4;

/** Which way a device is turned, kept beside its lock: the stream helper
 *  (sim/simstream.m) writes it when it turns the device and reads it to stand
 *  each frame upright. */
export function orientationPath(udid: string, dir = lockDir()): string {
  return path.join(dir, `${udid}.orientation`);
}

export function readOrientation(udid: string, dir = lockDir()): SimOrientation {
  try {
    const o = Number(fs.readFileSync(orientationPath(udid, dir), "utf-8").trim());
    return o === 2 || o === 3 || o === 4 ? o : 1;
  } catch {
    return 1;
  }
}

/** The device was booted or shut down: it starts upright again. */
export function forgetOrientation(udid: string, dir = lockDir()): void {
  fs.rmSync(orientationPath(udid, dir), { force: true });
}

export function writePool(devices: PoolDevice[], home: string = process.env.HOME || os.homedir()): void {
  const file = poolFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ devices }, null, 2)}\n`);
}

export { isPidAlive as pidAlive };

function psField(pid: number, field: "ppid" | "comm"): string {
  const r = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf-8" });
  return (r.stdout ?? "").trim();
}

/** Programs that run other programs: never the owner of a lock. */
const WRAPPERS = new Set(["bash", "sh", "zsh", "fish", "dash", "login", "script", "timeout", "env", "nice", "caffeinate", "xargs", "sudo"]);

export interface ProcInfo {
  ppid: number;
  comm: string;
}

/**
 * The process that should own a lock: walk up from `start` past shells and
 * wrappers to the first real program (claude, codex, node, bun…). A chain that
 * ends at tmux or launchd is a human shell, and then the outermost shell owns
 * it, so the lock dies with the pane.
 */
export function ownerPid(start: number, info: (pid: number) => ProcInfo | null = defaultProcInfo): number {
  let pid = start;
  let lastShell: number | undefined;
  for (let hops = 0; pid > 1 && hops < 64; hops++) {
    const p = info(pid);
    if (!p) break;
    const comm = path.basename(p.comm).replace(/^-/, "");
    if (WRAPPERS.has(comm)) {
      lastShell = pid;
      pid = p.ppid;
      continue;
    }
    if (!comm || comm.startsWith("tmux") || comm === "launchd") break;
    return pid;
  }
  return lastShell ?? start;
}

function defaultProcInfo(pid: number): ProcInfo | null {
  const comm = psField(pid, "comm");
  if (!comm) return null;
  return { comm, ppid: parseInt(psField(pid, "ppid"), 10) || 0 };
}

/** This command's owner: SIM_OWNER_PID when set, else the walk from our parent. */
export function callerOwnerPid(env: NodeJS.ProcessEnv = process.env): number {
  const named = parseInt(env.SIM_OWNER_PID ?? "", 10);
  return Number.isFinite(named) && named > 0 ? named : ownerPid(process.ppid);
}

const lockPath = (udid: string, dir: string) => {
  if (!/^[A-Za-z0-9-]+$/.test(udid)) throw new Error("invalid simulator UDID");
  return path.join(dir, `${udid}.lock`);
};

function readNum(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, "utf-8").trim();
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    return Number.isSafeInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

export interface ReadLockOptions {
  withOwner?: boolean;
  /** Supplied process table for filesystem-only tests. */
  pidAlive?: (pid: number) => boolean;
}

export interface CustodyOptions {
  pool?: PoolDevice[];
  dir?: string;
  owner?: number;
  session?: string | null;
  env?: NodeJS.ProcessEnv;
  pidAlive?: (pid: number) => boolean;
}

function caller(opts: CustodyOptions): { owner: number; session: string | null } {
  return {
    owner: opts.owner ?? callerOwnerPid(opts.env),
    session: opts.session === undefined ? sessionIdFromEnv(opts.env) : opts.session,
  };
}

/** Even unreadable named metadata stays out of the pool's watch and reaper. */
function namedDevice(udid: string, dir: string): PoolDevice | undefined {
  const file = path.join(lockPath(udid, dir), "device.json");
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (value?.mode === "named" && value.udid === udid && typeof value.name === "string") return { udid, name: value.name };
  } catch {}
  return fs.existsSync(file) ? { udid, name: udid } : undefined;
}

/** `withOwner: false` skips the `ps` that names the owner's program: the daemon polls this. */
export function readLock(udid: string, dir = lockDir(), opts: ReadLockOptions = {}): Omit<PoolEntry, "index" | "name" | "udid"> {
  const p = lockPath(udid, dir);
  if (!fs.existsSync(p)) return { state: "free" };
  const rawPid = readNum(path.join(p, "pid"));
  const pid = rawPid && rawPid <= 0x7fff_ffff ? rawPid : undefined;
  let session: string | undefined;
  try { session = fs.readFileSync(path.join(p, "session"), "utf-8").trim() || undefined; } catch {}
  const alive = pid !== undefined && (opts.pidAlive ?? isPidAlive)(pid);
  return {
    // mkdir publishes the lock before its stamp. An absent or malformed pid
    // proves nothing about liveness, even on an old directory: fail closed.
    state: pid === undefined || alive ? "held" : "stale",
    mode: namedDevice(udid, dir) ? "named" : "pool",
    pid,
    session,
    since: readNum(path.join(p, "since")),
    owner: alive && pid && opts.withOwner !== false ? path.basename(psField(pid, "comm")) || undefined : undefined,
  };
}

export function poolStatus(pool = readPool(), dir = lockDir(), opts: ReadLockOptions = {}): PoolEntry[] {
  return pool.map((d, index) => ({ ...d, index, ...readLock(d.udid, dir, opts) })).filter((e) => e.mode !== "named");
}

/** Device operations take the outer operation lock first. Reaping also keeps
 * custody locked through shutdown so a pool acquisition cannot slip in. */
function withCustody<T>(udid: string, dir: string, fn: () => T, waitMs?: number): T {
  return withFileLockSync(`${lockPath(udid, dir)}.custody`, fn, { waitMs, staleMs: Infinity });
}

/** Called under the shared operation lock. Re-read custody, keep acquisition
 * excluded throughout synchronous cleanup, and remove only the stale lease
 * just checked when cleanup returns true. Undefined means held/initializing
 * or named; false means no stale lease was removed. Never call releaseLock
 * inside cleanup: this function already holds its serialization. */
export function withUnownedPoolDevice(
  udid: string,
  dir: string,
  cleanup: (lock: ReturnType<typeof readLock>) => boolean,
  opts: ReadLockOptions = {},
): boolean | undefined {
  return withCustody(udid, dir, () => {
    const lock = readLock(udid, dir, { ...opts, withOwner: false });
    if (lock.state === "held" || lock.mode === "named") return undefined;
    return cleanup(lock) && lock.state === "stale" ? removeLock(udid, dir) : false;
  }, 0);
}

/** Low-level legacy/reaper helper. CLI mutations must use releaseOwnedLock. */
export function releaseLock(udid: string, dir = lockDir()): boolean {
  return withCustody(udid, dir, () => removeLock(udid, dir));
}

function removeLock(udid: string, dir: string): boolean {
  const p = lockPath(udid, dir);
  if (!fs.existsSync(p)) return false;
  fs.rmSync(p, { recursive: true, force: true });
  return true;
}

export interface AcquireResult {
  device: PoolDevice;
  index: number;
  mode?: "pool" | "named";
  /** A stale lock this acquire took over: whose it was. */
  reclaimed?: number;
}

/** Take one pool simulator for `owner`; `preferred` is tried first. Null when every one is held. */
export function acquire(opts: CustodyOptions & { preferred?: number } = {}): AcquireResult | null {
  const pool = opts.pool ?? readPool(opts.env);
  const order = pool.map((_, i) => i);
  if (opts.preferred !== undefined && opts.preferred >= 0 && opts.preferred < pool.length) {
    order.splice(order.indexOf(opts.preferred), 1);
    order.unshift(opts.preferred);
  }
  for (const i of order) {
    const got = acquireDevice(pool[i], i, "pool", opts);
    if (got) return got;
  }
  return null;
}

/** Resolve only an exact, unique, available name; never guess between runtimes. */
export function resolveNamedDevice<T extends PoolDevice & { available: boolean }>(name: string, devices: readonly T[]): T {
  const matches = devices.filter((d) => d.name === name && d.available);
  if (!matches.length) throw new Error(`no available simulator named "${name}"`);
  if (matches.length !== 1) throw new Error(`more than one available simulator is named "${name}"; use a unique name`);
  return matches[0];
}

export function acquireNamed(opts: CustodyOptions & { name: string; devices: readonly (PoolDevice & { available: boolean })[] }): AcquireResult | null {
  return acquireDevice(resolveNamedDevice(opts.name, opts.devices), -1, "named", opts);
}

function acquireDevice(device: PoolDevice, index: number, mode: "pool" | "named", opts: CustodyOptions): AcquireResult | null {
  const dir = opts.dir ?? lockDir(opts.env);
  const { owner, session } = caller(opts);
  if (!Number.isInteger(owner) || owner <= 0 || owner > 0x7fff_ffff) throw new Error("invalid simulator owner PID");
  return withCustody(device.udid, dir, () => {
    const lock = readLock(device.udid, dir, { withOwner: false, pidAlive: opts.pidAlive });
    if (lock.state === "held" || (mode === "pool" && lock.mode === "named")) return null;
    const reclaimed = lock.state === "stale" ? lock.pid : undefined;
    if (lock.state === "stale") removeLock(device.udid, dir);
    const p = lockPath(device.udid, dir);
    try {
      fs.mkdirSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw err;
    }
    // PID is the commit marker. A reader cannot authorize an incomplete lock.
    // A failed initialization deliberately leaves a held, unowned lock.
    if (mode === "named") fs.writeFileSync(path.join(p, "device.json"), JSON.stringify({ mode, udid: device.udid, name: device.name }));
    fs.writeFileSync(path.join(p, "since"), `${Math.floor(Date.now() / 1000)}\n`);
    if (session) fs.writeFileSync(path.join(p, "session"), `${session}\n`);
    fs.writeFileSync(path.join(p, "pid"), `${owner}\n`);
    return { device: { udid: device.udid, name: device.name }, index, mode, ...(reclaimed ? { reclaimed } : {}) };
  });
}

/** The per-device lock metadata is the named registry: no shared file to lose
 * concurrent updates to, and no named entries admitted to readPool/reap. */
export function custodyStatus(pool = readPool(), dir = lockDir(), opts: ReadLockOptions = {}): PoolEntry[] {
  const status = poolStatus(pool, dir, opts);
  let files: string[];
  try { files = fs.readdirSync(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return status;
    throw err;
  }
  for (const file of files.sort()) {
    if (!/^[A-Za-z0-9-]+\.lock$/.test(file)) continue;
    const device = namedDevice(file.slice(0, -5), dir);
    if (!device) continue;
    const lock = readLock(device.udid, dir, opts);
    if (lock.mode === "named") status.push({ ...device, index: -1, ...lock });
  }
  return status;
}

/**
 * The pool simulator one of these sessions holds, read without spawning
 * anything, so the daemon can ask on a timer (sim/watch.ts).
 */
export function heldBySession(sessions: string[], pool = readPool(), dir = lockDir(), opts: ReadLockOptions = {}): PoolEntry | undefined {
  if (!sessions.length) return undefined;
  for (const [index, d] of pool.entries()) {
    const lock = readLock(d.udid, dir, { ...opts, withOwner: false });
    if (lock.mode !== "named" && lock.pid && lock.state === "held" && lock.session && sessions.includes(lock.session)) return { ...d, index, ...lock };
  }
  return undefined;
}

/**
 * Session identity wins over a shared process owner. PID-only legacy/human
 * callers retain their fallback when one side has no session identity.
 */
export function heldByCaller(status?: PoolEntry[], owner?: number, session?: string | null, opts: CustodyOptions = {}): PoolEntry | undefined {
  const identity = caller({ ...opts, ...(owner === undefined ? {} : { owner }), ...(session === undefined ? {} : { session }) });
  const entries = status ?? custodyStatus(opts.pool ?? readPool(opts.env), opts.dir ?? lockDir(opts.env), { withOwner: false, pidAlive: opts.pidAlive });
  return entries.find((e) => owns(e, identity.owner, identity.session));
}

function owns(entry: Pick<PoolEntry, "state" | "pid" | "session">, owner: number, session: string | null): boolean {
  if (entry.state !== "held" || !entry.pid) return false;
  if (entry.session && session) return entry.session === session;
  return entry.pid === owner;
}

/** Re-read under the caller's operation lock immediately before every mutable
 * command, including explicit --udid. This assertion does not serialize I/O. */
export function assertOwnedTarget(udid?: string, opts: CustodyOptions = {}): PoolEntry {
  const dir = opts.dir ?? lockDir(opts.env);
  const pool = opts.pool ?? readPool(opts.env);
  const { owner, session } = caller(opts);
  const id = udid ?? heldByCaller(undefined, owner, session, { ...opts, pool, dir })?.udid;
  if (!id) throw new Error("this session holds no simulator; run cast sim acquire first");
  const lock = readLock(id, dir, { withOwner: false, pidAlive: opts.pidAlive });
  if (!owns(lock, owner, session)) throw new Error(`simulator ${id} is not held by this session; acquire it before changing it`);
  const index = pool.findIndex((d) => d.udid === id);
  const device = namedDevice(id, dir) ?? pool[index] ?? { udid: id, name: id };
  return { ...device, index: lock.mode === "named" ? -1 : index, ...lock };
}

/** Never release another session's lease, even when it shares our parent PID.
 * Keep the CLI operation lock held through shutdown and this removal. */
export function releaseOwnedLock(udid: string, opts: CustodyOptions = {}): boolean {
  const dir = opts.dir ?? lockDir(opts.env);
  return withCustody(udid, dir, () => {
    assertOwnedTarget(udid, { ...opts, dir });
    return removeLock(udid, dir);
  });
}
