/**
 * What this machine knows of its own reservation (devices.reserved_for), for the background fetches that must leave a
 * machine kept for its records alone. The server's heartbeat does not say it, so the git sweep asks for this device's
 * row now and then (refreshOwnReservation) and keeps the last answer in one small file, which every process reads.
 *
 * Only a row that is there says something: a reservation, or none. A failed read, or no row for this device, leaves the
 * last answer standing, however old; with no answer at all the reservation is unknown. The file names the device it
 * was read for, so a machine copied from another does not take over that one's answer.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isRecordsReservation } from "@codecast/shared/contracts";
import { codecastPath } from "../codecastDir.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { deviceId } from "../remote/device.js";
import { execFileAsync } from "../proc.js";
import { heldAmong, readTreePolicy, realSpelling } from "./treePolicy.js";

/** How often the server is asked, after an answer or after a failed try. */
export const RESERVATION_READ_EVERY_MS = 10 * 60_000;
/** How long one try may take. */
export const RESERVATION_READ_LIMIT_MS = 5_000;

export interface ReservationRow { device_id: string; reserved_for?: string | null }
export type OwnReservation = { known: false } | { known: true; reservedFor: string | null; readAt: number };

export const ownReservationFile = () => codecastPath("own-reservation.json");

/** The last answer recorded for this device, or unknown. */
export function readOwnReservation(id: string = deviceId()): OwnReservation {
  try {
    const raw = JSON.parse(fs.readFileSync(ownReservationFile(), "utf-8"));
    if (raw?.device_id !== id || typeof raw.read_at !== "number") return { known: false };
    if (raw.reserved_for !== null && typeof raw.reserved_for !== "string") return { known: false };
    return { known: true, reservedFor: raw.reserved_for, readAt: raw.read_at };
  } catch {
    return { known: false };
  }
}

/** Whether this machine is known not to be kept for its records. One whose reservation was never read counts as kept. */
export function knownNotForRecords(own: OwnReservation = readOwnReservation()): boolean {
  return own.known && !isRecordsReservation({ reserved_for: own.reservedFor });
}

async function serverRows(): Promise<ReservationRow[]> {
  const { convexClient } = await import("../remote/convexClient.js");
  const cc = await convexClient({ timeoutMs: RESERVATION_READ_LIMIT_MS });
  return cc.client.query(cc.api.devices.listDevices, { api_token: cc.token });
}

let lastTry = -Infinity;
let lastFailure = "";
let asking: Promise<void> | null = null;
let writeFailure = "";

/** Test hook: forget when the server was last asked. */
export function resetOwnReservationState(): void {
  lastTry = -Infinity;
  lastFailure = "";
  asking = null;
  writeFailure = "";
}

/**
 * Ask the server for this device's row, at most once per RESERVATION_READ_EVERY_MS whether the last try answered or
 * not, and record the answer. A call while a question is under way waits for that one's answer, so no caller goes on
 * from the answer before it. Never throws and never takes longer than RESERVATION_READ_LIMIT_MS; a failure is one log
 * line until it changes.
 */
export function refreshOwnReservation(deps: { log: (line: string) => void; rows?: () => Promise<ReservationRow[]>; id?: string; now?: number }): Promise<void> {
  if (asking) return asking;
  const now = deps.now ?? Date.now();
  if (now - lastTry < RESERVATION_READ_EVERY_MS) return Promise.resolve();
  lastTry = now;
  const run = ask(deps, now).finally(() => { if (asking === run) asking = null; });
  asking = run;
  return run;
}

async function ask(deps: { log: (line: string) => void; rows?: () => Promise<ReservationRow[]>; id?: string }, now: number): Promise<void> {
  const id = deps.id ?? deviceId();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race([
      (deps.rows ?? serverRows)(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${RESERVATION_READ_LIMIT_MS / 1000}s`)), RESERVATION_READ_LIMIT_MS); }),
    ]);
    const mine = rows.filter((r) => r.device_id === id);
    if (!mine.length) throw new Error("the server lists no row for this device");
    // Kept for its records when any of its rows says so.
    const labels = mine.map((r) => r.reserved_for?.trim()).filter((l): l is string => !!l);
    const label = labels.find((l) => isRecordsReservation({ reserved_for: l })) ?? labels[0] ?? null;
    writeFileAtomic(ownReservationFile(), JSON.stringify({ device_id: id, reserved_for: label, read_at: now }));
    lastFailure = "";
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (why !== lastFailure) deps.log(`[GITPLANE] this machine's reservation could not be read (${why.slice(0, 160)}); the last answer stands`);
    lastFailure = why;
  } finally {
    clearTimeout(timer);
  }
}

export interface FetchHold {
  kind: "records" | "held" | "unknown";
  why: string;
  /** Why nothing may be fetched in the background either, or null: then a fetch goes, sparing every name and git's clean-up (fetchHold.ts). */
  noFetch: string | null;
}

/**
 * Why the repository at `root` (its shared git directory `commonDir`) is to be left whole, or null. "records": a
 * machine kept for its records. "held": the never-touch list covers the checkout, the main checkout, the git directory
 * or any other worktree of the repository, all of which a fetch writes for, or cannot be read. "unknown": the
 * reservation was never read here, which counts as kept but is no hold seen (noteHoldSeen).
 */
export async function fetchHold(root: string, commonDir: string | null): Promise<FetchHold | null> {
  const own = readOwnReservation();
  if (own.known && isRecordsReservation({ reserved_for: own.reservedFor })) {
    const why = `this machine is kept for its records (${own.reservedFor})`;
    return { kind: "records", why, noFetch: why };
  }
  const unread = own.known ? null : "this machine's reservation could not be read yet";
  const listed = heldAmong([root, ...(commonDir ? [commonDir, ...(path.basename(commonDir) === ".git" ? [path.dirname(commonDir)] : []), ...(await linkedTrees(commonDir))] : [])]);
  if (listed) return { kind: "held", why: listed, noFetch: unread };
  return unread ? { kind: "unknown", why: unread, noFetch: unread } : null;
}

/** Where the linked worktrees of the repository at `commonDir` stand, read only when the list names single paths. */
async function linkedTrees(commonDir: string): Promise<string[]> {
  const policy = readTreePolicy();
  if ("unreadable" in policy || policy.hold.host || !policy.hold.paths.length) return [];
  const admin = path.join(commonDir, "worktrees");
  const names = await fs.promises.readdir(admin).catch(() => [] as string[]);
  const trees = await Promise.all(names.map(async (name) => {
    const at = (await fs.promises.readFile(path.join(admin, name, "gitdir"), "utf-8").catch(() => "")).trim();
    return at ? path.dirname(path.resolve(path.join(admin, name), at)) : null;
  }));
  return trees.filter((t): t is string => t !== null);
}

/**
 * When this version last saw a hold: `at` for the whole machine (a hold on the host, a list it cannot read, a machine
 * kept for its records), `paths` for a hold on single repositories, by their shared git directory. Every sweep under a
 * hold renews it, and nothing removes it. No file: this machine was never held, as before.
 */
export const holdSeenFile = () => codecastPath("hold-seen.json");

type HoldSeen = { at?: number; paths?: Record<string, number> };

function readHoldSeen(): HoldSeen | null | "unreadable" {
  let text: string;
  try {
    text = fs.readFileSync(holdSeenFile(), "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const raw = JSON.parse(text);
    const at = raw?.at;
    const paths = raw?.paths ?? {};
    if ((at !== undefined && typeof at !== "number") || typeof paths !== "object" || Array.isArray(paths) || Object.values(paths).some((v) => typeof v !== "number")) return "unreadable";
    return { ...(at !== undefined ? { at } : {}), paths };
  } catch {
    return "unreadable";
  }
}

/** `seen` with `at` and each of `paths` at `now`, no time lowered. */
function merged(seen: HoldSeen | null, at: number | undefined, paths: string[], now: number): HoldSeen {
  const out: HoldSeen = { ...seen, paths: { ...seen?.paths } };
  if (at !== undefined) out.at = Math.max(seen?.at ?? at, at);
  for (const p of paths) out.paths![p] = Math.max(out.paths![p] ?? now, now);
  return out;
}

/** Record a hold seen now, for the machine or for the repository whose shared git directory is `commonDir`. A file that cannot be read is left as it is: it already counts as a hold. An unread reservation is no hold seen. */
export function noteHoldSeen(hold: FetchHold["kind"], commonDir: string, now = Date.now()): void {
  if (hold === "unknown") return;
  try {
    const seen = readHoldSeen();
    if (seen === "unreadable") return;
    const policy = readTreePolicy();
    const whole = hold === "records" || "unreadable" in policy || !!policy.hold.host;
    writeFileAtomic(holdSeenFile(), JSON.stringify(merged(seen, whole ? now : undefined, whole ? [] : [commonDir], now)));
  } catch { /* the next sweep tries again */ }
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === "/" ? dir : `${dir}/`);
const spelled = (p: string) => [...new Set([path.resolve(p), realSpelling(p)])];
/** Whether a hold recorded at `held` covered `target`, as heldReason judges a path: the one in or above the other, symlinks resolved. */
const covers = (held: string, target: string) => spelled(held).some((h) => spelled(target).some((t) => within(t, h) || within(h, t)));

/**
 * When a hold over the repository at `root` (shared git directory `commonDir`) was last seen: null when never,
 * "unreadable" when that cannot be told.
 */
export function lastHoldSeen(root: string, commonDir: string): number | null | "unreadable" {
  const seen = readHoldSeen();
  if (seen === null || seen === "unreadable") return seen;
  const times = [seen.at, ...Object.entries(seen.paths ?? {}).filter(([p]) => covers(p, root) || covers(p, commonDir)).map(([, at]) => at)];
  const known = times.filter((t): t is number => t !== undefined);
  return known.length ? Math.max(...known) : null;
}

/** The shared git directory of the repository `p` lies in, or null: asked of the nearest folder of it that exists. */
async function commonDirOf(p: string): Promise<string | null> {
  for (let at = path.resolve(p); ; at = path.dirname(at)) {
    try {
      if (fs.statSync(at).isDirectory()) {
        const { stdout } = await execFileAsync("git", ["-C", at, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", timeout: 10_000 });
        return String(stdout).trim() || null;
      }
    } catch {
      if (fs.existsSync(at)) return null;
    }
    if (at === path.dirname(at)) return null;
  }
}

/**
 * Record every hold this machine has now, whether or not any repository is swept: the daemon's held-trash pass calls
 * it every minute, sessions or none. The host held, a list that cannot be read, or a machine kept for its records:
 * `at`. Each held path as written, and its repository's shared git directory when it lies in one. A machine kept for
 * its records is asked of the server at most every ten minutes (refreshOwnReservation). Never throws.
 */
export async function noteHoldsListed(deps: { log: (line: string) => void; refreshReservation?: () => Promise<void>; now?: number }): Promise<void> {
  try {
    await (deps.refreshReservation ?? (() => refreshOwnReservation({ log: deps.log })))().catch(() => {});
    const now = deps.now ?? Date.now();
    const policy = readTreePolicy();
    const own = readOwnReservation();
    const whole = "unreadable" in policy || !!policy.hold.host || (own.known && isRecordsReservation({ reserved_for: own.reservedFor }));
    const held = "unreadable" in policy ? [] : policy.hold.paths.map((h) => h.path);
    if (!whole && !held.length) return;
    // Every git question first: from the read to the write nothing waits, so what a sweep wrote meanwhile stays.
    const commons = (await Promise.all(held.map(commonDirOf))).filter((c): c is string => !!c);
    const seen = readHoldSeen();
    if (seen === "unreadable") return;
    writeFileAtomic(holdSeenFile(), JSON.stringify(merged(seen, whole ? now : undefined, [...held, ...commons], now)));
    writeFailure = "";
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // By its kind: the text names a temporary file of its own each time.
    const kind = (err as NodeJS.ErrnoException)?.code ?? why;
    if (kind !== writeFailure) deps.log(`[WORKTREE-HELD] the record of holds could not be written: ${why}`);
    writeFailure = kind;
  }
}
