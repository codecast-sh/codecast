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
import { isRecordsReservation } from "@codecast/shared/contracts";
import { codecastPath } from "../codecastDir.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { deviceId } from "../remote/device.js";
import { heldReason, readTreePolicy } from "./treePolicy.js";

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

async function serverRows(): Promise<ReservationRow[]> {
  const { convexClient } = await import("../remote/convexClient.js");
  const cc = await convexClient({ timeoutMs: RESERVATION_READ_LIMIT_MS });
  return cc.client.query(cc.api.devices.listDevices, { api_token: cc.token });
}

let lastTry = -Infinity;
let lastFailure = "";

/** Test hook: forget when the server was last asked. */
export function resetOwnReservationState(): void {
  lastTry = -Infinity;
  lastFailure = "";
}

/**
 * Ask the server for this device's row, at most once per RESERVATION_READ_EVERY_MS whether the last try answered or
 * not, and record the answer. Never throws and never takes longer than RESERVATION_READ_LIMIT_MS; a failure is one
 * log line until it changes.
 */
export async function refreshOwnReservation(deps: { log: (line: string) => void; rows?: () => Promise<ReservationRow[]>; id?: string; now?: number }): Promise<void> {
  const now = deps.now ?? Date.now();
  if (now - lastTry < RESERVATION_READ_EVERY_MS) return;
  lastTry = now;
  const id = deps.id ?? deviceId();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race([
      (deps.rows ?? serverRows)(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${RESERVATION_READ_LIMIT_MS / 1000}s`)), RESERVATION_READ_LIMIT_MS); }),
    ]);
    const mine = rows.find((r) => r.device_id === id);
    if (!mine) throw new Error("the server lists no row for this device");
    writeFileAtomic(ownReservationFile(), JSON.stringify({ device_id: id, reserved_for: mine.reserved_for?.trim() || null, read_at: now }));
    lastFailure = "";
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (why !== lastFailure) deps.log(`[GITPLANE] this machine's reservation could not be read (${why.slice(0, 160)}); the last answer stands`);
    lastFailure = why;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a background fetch of the repository at `root` (its shared git directory `commonDir`) must spare what it would
 * remove: "records" for a machine kept for its records, which fetches nothing; "held" when the never-touch list holds
 * either; "unknown" when the reservation was never read here, which spares the names this time but is no hold seen.
 * Null: fetch as always.
 */
export function fetchHold(root: string, commonDir: string | null): "records" | "held" | "unknown" | null {
  const own = readOwnReservation();
  if (own.known && isRecordsReservation({ reserved_for: own.reservedFor })) return "records";
  if (heldReason(root) !== null || (commonDir && heldReason(commonDir) !== null)) return "held";
  return own.known ? null : "unknown";
}

/**
 * What a fetch adds for a hold: no prune, whatever the repository's config says, none of git's clean-up after, and git's
 * own words, which the sweep reads (gitPlane.ts nameClashes) and which a caller joining another's fetch gets too.
 */
export const SPARING_FETCH = { args: ["--no-prune"], config: ["gc.auto=0", "maintenance.auto=false"], env: { LC_ALL: "C" } };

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

/** Record a hold seen now, for the machine or for the repository whose shared git directory is `commonDir`. A file that cannot be read is left as it is: it already counts as a hold. */
export function noteHoldSeen(hold: "records" | "held", commonDir: string, now = Date.now()): void {
  try {
    const seen = readHoldSeen();
    if (seen === "unreadable") return;
    const policy = readTreePolicy();
    const whole = hold === "records" || "unreadable" in policy || !!policy.hold.host;
    const next: HoldSeen = whole ? { ...seen, at: now } : { ...seen, paths: { ...seen?.paths, [commonDir]: now } };
    writeFileAtomic(holdSeenFile(), JSON.stringify(next));
  } catch { /* the next sweep tries again */ }
}

/** When a hold over the repository at `commonDir` was last seen: null when never, "unreadable" when that cannot be told. */
export function lastHoldSeen(commonDir: string): number | null | "unreadable" {
  const seen = readHoldSeen();
  if (seen === null || seen === "unreadable") return seen;
  const times = [seen.at, seen.paths?.[commonDir]].filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : null;
}
