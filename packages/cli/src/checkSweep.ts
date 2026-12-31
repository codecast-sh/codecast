/**
 * The typecheck cache keeps one folder per checkout (watchDir: `<sha256(root)[:12]>-<basename>/<project>`), holding a
 * watcher's state, tsc's build info and logs. Nothing removed them, and on one Mac 479 of them held about 1 GB, most of
 * them for worktrees long gone (ct-121879). This clears them, at most once a day per machine, from an ask:
 *
 * - a folder whose checkout is gone, when it records that checkout (CHECKOUT_FILE, written by every ask from now on,
 *   and only trusted when its path hashes to the folder's own name). "Gone" means its parent directory is there and it
 *   is not: a checkout whose parent is missing may sit on a disk that is not mounted, and counts as present;
 * - any folder unused for UNUSED_DAYS, by the newest time anything in it was written. A folder from before the record
 *   is judged by this rule alone: its name holds only a hash and a basename, never enough to tell where it lived.
 *
 * Never a folder a watcher runs in (a state.json whose pid is alive), nor one written in the last hour, nor anything
 * that is not a plain directory named like a checkout's: peaks/, queue/, the lock and the logs stay. Symlinks are
 * neither followed nor counted. What it clears, and how much, goes to SWEEP_LOG.
 *
 * It removes only while REMOVE is on and the machine is known to have no reservation (machineMayRemove); otherwise it
 * logs what it would remove.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { checkHome } from "./checkPlaces.js";
import { isPidAlive } from "./pidAlive.js";
import { readOwnReservation, type OwnReservation } from "./workspace/ownReservation.js";

/**
 * Off: the sweep decides as it would and logs "would remove", and removes nothing. The stop on deletions on every
 * machine (Ashot, Dec 27, 2026) stands until a person lifts it; only a reviewed change after that yes turns this on.
 * Nothing else does: no flag, setting or environment variable.
 */
const REMOVE = false;

export const CHECKOUT_FILE = "checkout";
export const SWEEP_LOG = "sweep.log";
const SWEEP_STAMP = "last-sweep";
export const UNUSED_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;
/** A checkout's folder: twelve hex digits of its path's hash, a dash, its basename. */
const TREE_NAME = /^[0-9a-f]{12}-./;

const keyOf = (root: string): string => createHash("sha256").update(root).digest("hex").slice(0, 12);

/**
 * Write down which checkout a tree's folder belongs to, so a later sweep can tell when it is gone, and mark the folder
 * used: an ask answered from an existing build may write nothing else, and an ask in a checkout idle for 14 days runs
 * the sweep just before it uses its folder again. The record's time moves on every ask; its content is written once.
 */
export function recordCheckout(root: string, home = checkHome(), now = Date.now()): void {
  try {
    const dir = path.join(home, `${keyOf(root)}-${path.basename(root)}`);
    const file = path.join(dir, CHECKOUT_FILE);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, root);
    }
    const t = new Date(now);
    fs.utimesSync(file, t, t);
  } catch {}
}

/** The checkout a folder records, if the record is there and its path hashes to the folder's name. */
function recordedCheckout(treeDir: string): string | null {
  try {
    const root = fs.readFileSync(path.join(treeDir, CHECKOUT_FILE), "utf-8").trim();
    return path.isAbsolute(root) && path.basename(treeDir).startsWith(`${keyOf(root)}-`) ? root : null;
  } catch {
    return null;
  }
}

/** Where disks are mounted: a checkout that is a disk's own top folder is missing whenever that disk is away. */
const MOUNT_PARENTS = new Set(["/Volumes", "/mnt", "/media"]);

/** Gone only when its parent is there to say so: a missing parent may be a disk that is not mounted. */
export function checkoutGone(root: string): boolean {
  if (MOUNT_PARENTS.has(path.dirname(root))) return false;
  try {
    if (!fs.statSync(path.dirname(root)).isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    fs.lstatSync(root);
    return false;
  } catch (e: any) {
    return e?.code === "ENOENT";
  }
}

/** Bytes and the newest write under a folder, by lstat: a symlink is its own small entry, never what it points at. */
function measure(dir: string): { bytes: number; newest: number } {
  let bytes = 0;
  let newest = 0;
  const walk = (p: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    bytes += st.size;
    newest = Math.max(newest, st.mtimeMs);
    if (!st.isDirectory()) return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(p);
    } catch {}
    for (const n of names) walk(path.join(p, n));
  };
  walk(dir);
  return { bytes, newest };
}

/** Whether a watcher still runs in any of the folder's projects. */
function watcherRuns(treeDir: string, alive: (pid: number) => boolean): boolean {
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(treeDir);
  } catch {
    return true;
  }
  for (const project of projects) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(treeDir, project, "state.json"), "utf-8"));
      if (typeof s?.pid === "number" && alive(s.pid)) return true;
    } catch {}
  }
  return false;
}

export type SweepResult = {
  /** The folders this pass chose, with why and how big. */
  folders: Array<{ name: string; reason: "checkout gone" | "unused"; bytes: number }>;
  kept: number;
  /** Whether it removed them; otherwise it only logged what it would remove, and why not. */
  removes: boolean;
  why?: string;
};

/**
 * Whether this machine may remove anything, read from the file the daemon keeps of its reservation (ownReservation.ts,
 * no server call). Only a machine known to have no reservation may: one kept for its records or reserved for anything
 * else (recovery, CI, off) keeps every folder, and so does one whose reservation was never read here.
 */
export function machineMayRemove(own: OwnReservation = readOwnReservation()): { may: boolean; why?: string } {
  if (!own.known) return { may: false, why: "this machine's reservation is unknown" };
  if (own.reservedFor !== null) return { may: false, why: `this machine is reserved (${own.reservedFor.slice(0, 80)})` };
  return { may: true };
}

/** One pass over the cache. It removes only when asked to and the machine is not reserved; else it logs. */
export function sweepTypecheckCache(o: { home?: string; now?: number; alive?: (pid: number) => boolean; remove?: boolean; machine?: () => { may: boolean; why?: string } } = {}): SweepResult {
  const home = o.home ?? checkHome();
  const now = o.now ?? Date.now();
  const alive = o.alive ?? isPidAlive;
  const asked = o.remove ?? REMOVE;
  const machine = asked ? (o.machine ?? machineMayRemove)() : { may: false, why: "removal is off in this version" };
  const out: SweepResult = { folders: [], kept: 0, removes: machine.may, ...(machine.why ? { why: machine.why } : {}) };
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    // withFileTypes reads the entry itself: a symlink is never a directory here, so none is followed out of the cache.
    if (!entry.isDirectory() || !TREE_NAME.test(entry.name)) continue;
    const treeDir = path.join(home, entry.name);
    const { bytes, newest } = measure(treeDir);
    const root = recordedCheckout(treeDir);
    const reason = root && checkoutGone(root) ? "checkout gone" : now - newest > UNUSED_DAYS * DAY_MS ? "unused" : null;
    if (!reason || now - newest < RECENT_MS || watcherRuns(treeDir, alive)) {
      out.kept++;
      continue;
    }
    // Measuring a large folder takes a while: a watcher or an ask that began meanwhile keeps it.
    if (watcherRuns(treeDir, alive) || measure(treeDir).newest > newest) {
      out.kept++;
      continue;
    }
    if (out.removes) {
      try {
        fs.rmSync(treeDir, { recursive: true, force: true });
      } catch {
        out.kept++;
        continue;
      }
    }
    out.folders.push({ name: entry.name, reason, bytes });
  }
  if (out.folders.length) {
    const at = new Date(now).toISOString();
    const verb = out.removes ? "removed" : "would remove";
    const total = out.folders.reduce((n, r) => n + r.bytes, 0);
    const lines = out.folders.map((r) => `${at} ${verb} ${r.name} (${r.reason}, ${(r.bytes / 1048576).toFixed(1)} MB)`);
    lines.push(`${at} ${verb} ${out.folders.length} folders, ${(total / 1048576).toFixed(1)} MB, kept ${out.kept}${out.why ? `; nothing removed: ${out.why}` : ""}`);
    try {
      fs.appendFileSync(path.join(home, SWEEP_LOG), `${lines.join("\n")}\n`);
    } catch {}
  }
  return out;
}

/** The sweep, if a day has passed since the last one on this machine. Never throws: an ask goes on either way. */
export function sweepIfDue(home = checkHome(), now = Date.now()): SweepResult | null {
  try {
    const stamp = path.join(home, SWEEP_STAMP);
    let last = 0;
    try {
      last = fs.statSync(stamp).mtimeMs;
    } catch {}
    if (now - last < DAY_MS) return null;
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(stamp, "");
    return sweepTypecheckCache({ home, now });
  } catch {
    return null;
  }
}
