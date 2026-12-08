// The work queue (convex/workQueue.ts): a brand-new session starts only when
// one of its runner's machines has room for it, else it waits in a queue
// ordered by its priority's rank, then by arrival. This module holds the pure
// rules: when a machine has room, the sort key, and which machine a start
// goes to. PURE isomorphic code, no Node or DOM APIs.

import { pathUnderRoot, isReservedDevice } from "./cloudPlacement";
import { RESOURCE_STALE_MS, type ResourcePressure } from "./systemResources";

const GB = 1024 ** 3;

/** A machine with less memory than this in all never holds a session back. */
export const QUEUE_MIN_TOTAL_BYTES = 20 * GB;
/** The free memory a machine needs before it takes another start. */
export const QUEUE_MIN_FREE_BYTES = 16 * GB;
/** The gap between two queued starts on one machine, so the first one's memory shows in a report before the next. */
export const QUEUE_START_SPACING_MS = 2 * 60_000;

/**
 * The rank a session with no priority sorts at, after every real rank. Ranks
 * above it are read as it. Kept under 900 so the largest key (900 × 1e13 plus
 * a ms timestamp) stays below 2^53, where a double still counts single
 * milliseconds: at 1e6 two no-priority rows a second apart could share a key.
 */
export const NO_PRIORITY_RANK = 900;
const RANK_SCALE = 1e13;

/** A device row as the room rule reads it. `online` is the caller's DEVICE_ONLINE_MS judgment. */
export type QueueDevice = {
  device_id: string;
  online: boolean;
  is_remote?: boolean;
  reserved_for?: string | null;
  local_project_roots?: string[];
  queue_started_at?: number;
};

/** The latest resource sample a machine reported (machine_resources.snapshot.sample). */
export type QueueSample = { at: number; memoryTotal: number; memoryAvailable: number; pressure: ResourcePressure };

/**
 * Why a machine has no room, the first condition roomOf finds failed:
 * "unavailable" (offline, reserved, or no report within RESOURCE_STALE_MS),
 * "memory" (under QUEUE_MIN_FREE_BYTES free), "pressure" (not "normal"),
 * "spacing" (a queued start went there within QUEUE_START_SPACING_MS).
 */
export type RoomHold = "unavailable" | "memory" | "pressure" | "spacing";

export type Room =
  | { state: "room"; free: number }
  | { state: "full"; free: number | null; why: RoomHold }
  | { state: "too_small"; total: number };

/**
 * Whether a machine has room for a queued start. Room needs every one of:
 * online and not reserved, a sample at most RESOURCE_STALE_MS old, at least
 * QUEUE_MIN_TOTAL_BYTES in all and QUEUE_MIN_FREE_BYTES free, "normal"
 * pressure, and no queued start there in the last QUEUE_START_SPACING_MS.
 * "too_small" is read off the latest sample whatever its age: a machine's
 * total memory does not change.
 */
export function roomOf(device: QueueDevice, sample: QueueSample | null | undefined, now: number): Room {
  if (sample && sample.memoryTotal < QUEUE_MIN_TOTAL_BYTES) return { state: "too_small", total: sample.memoryTotal };
  const fresh = !!sample && now - sample.at <= RESOURCE_STALE_MS;
  if (!device.online || isReservedDevice(device) || !fresh) return { state: "full", free: fresh ? sample!.memoryAvailable : null, why: "unavailable" };
  const free = sample!.memoryAvailable;
  if (free < QUEUE_MIN_FREE_BYTES) return { state: "full", free, why: "memory" };
  if (sample!.pressure !== "normal") return { state: "full", free, why: "pressure" };
  if (device.queue_started_at !== undefined && now - device.queue_started_at < QUEUE_START_SPACING_MS) return { state: "full", free, why: "spacing" };
  return { state: "room", free };
}

/** The sort key a queued session is stored under: rank first, then arrival. */
export function queueKey(rank: number | null, at: number): number {
  return Math.min(rank ?? NO_PRIORITY_RANK, NO_PRIORITY_RANK) * RANK_SCALE + at;
}

/**
 * The key a dragged row takes between its new neighbours: their midpoint, or
 * one second past the end when it lands last (one before the start when first).
 */
export function movedKey(before: number | null, after: number | null): number {
  if (before !== null && after !== null) return (before + after) / 2;
  if (before !== null) return before + 1000;
  if (after !== null) return after - 1000;
  return queueKey(null, 0);
}

/** The narrowest gap respacedKeys leaves between two neighbours: a second of arrival. */
export const QUEUE_KEY_GAP = 1000;

/**
 * Keys in the same order, each at least QUEUE_KEY_GAP past the one before,
 * and otherwise unchanged: a gap halved by drags until no distinct midpoint is
 * left gets room again, while rows already far apart keep their keys (and so
 * their place against rows that queue later).
 */
export function respacedKeys(keys: readonly number[]): number[] {
  const out: number[] = [];
  for (const k of keys) out.push(out.length === 0 ? k : Math.max(k, out[out.length - 1] + QUEUE_KEY_GAP));
  return out;
}

/** What a start needs to know about itself to be placed. */
export type QueueStart = { paths: string[]; pinned: string | null };

/**
 * Whether a machine can run this start at all: the machine it was pinned to,
 * else one whose checkouts cover its path, else (no path) any local machine.
 */
export function canRun(start: QueueStart, d: QueueDevice): boolean {
  if (start.pinned) return d.device_id === start.pinned;
  if (start.paths.length === 0) return !d.is_remote;
  return (d.local_project_roots ?? []).some((r) => start.paths.some((p) => pathUnderRoot(p, r)));
}

export type Placement = { start: true; device: string | null } | { start: false };

/**
 * Where a start goes now, or that it waits. Only an online, unreserved
 * machine that can run it, is big enough (QUEUE_MIN_TOTAL_BYTES) and reported
 * within RESOURCE_STALE_MS can hold it back. With none, it starts at once on
 * its normal route (`device: null`), so a small fleet, or one whose reports
 * stopped, never strands it. With one, it starts on the
 * machine with room that has the most free memory, else it waits.
 */
type FleetMachine = { device: QueueDevice; sample: QueueSample | null | undefined };

/** The machines that can hold this start back: online, unreserved, able to run it, big enough and freshly reported. */
function holders(start: QueueStart, machines: FleetMachine[], now: number): FleetMachine[] {
  return machines.filter((m) => m.device.online && !isReservedDevice(m.device) && canRun(start, m.device)
    && !!m.sample && now - m.sample.at <= RESOURCE_STALE_MS && m.sample.memoryTotal >= QUEUE_MIN_TOTAL_BYTES);
}

export function placeStart(start: QueueStart, machines: FleetMachine[], now: number): Placement {
  const big = holders(start, machines, now);
  if (big.length === 0) return { start: true, device: null };
  let best: { id: string; free: number } | null = null;
  for (const m of big) {
    const room = roomOf(m.device, m.sample, now);
    if (room.state === "room" && (!best || room.free > best.free)) best = { id: m.device.device_id, free: room.free };
  }
  return best ? { start: true, device: best.id } : { start: false };
}

/** Why a start waits: the machine it waits on and what roomOf found failed there. */
export type QueueWait = { device_id: string; why: Exclude<RoomHold, "unavailable">; free: number };

/**
 * Why placeStart holds this start, or null when it would start now. Every
 * machine that can hold it back is full; this names the one closest to taking
 * it (the most free memory) and the condition roomOf failed there.
 */
export function waitReason(start: QueueStart, machines: FleetMachine[], now: number): QueueWait | null {
  if (placeStart(start, machines, now).start) return null;
  let best: QueueWait | null = null;
  for (const m of holders(start, machines, now)) {
    const room = roomOf(m.device, m.sample, now);
    // A holder is online, unreserved and fresh, so its room is never "unavailable".
    if (room.state !== "full" || room.why === "unavailable") continue;
    if (!best || room.free! > best.free) best = { device_id: m.device.device_id, why: room.why, free: room.free! };
  }
  return best;
}

/** "jb-m5-max has 9 GB free, needs 16 GB": a wait as /resources, the conversation and `cast queue` say it. */
export function waitWords(wait: QueueWait, machineName: string): string {
  if (wait.why === "memory") return `${machineName} has ${Math.floor(wait.free / GB)} GB free, needs ${QUEUE_MIN_FREE_BYTES / GB} GB`;
  if (wait.why === "pressure") return `${machineName} is under memory pressure`;
  return `another session just started on ${machineName}`;
}

/**
 * Where "Start now" sends a queued session, room or not: its pinned machine,
 * else the machine that can run it with the most free memory in its latest
 * sample, else null for the normal route.
 */
export function startNowDevice(start: QueueStart, machines: FleetMachine[]): string | null {
  if (start.pinned) return start.pinned;
  let best: { id: string; free: number } | null = null;
  for (const m of machines) {
    if (!m.device.online || isReservedDevice(m.device) || !canRun(start, m.device) || !m.sample) continue;
    if (!best || m.sample.memoryAvailable > best.free) best = { id: m.device.device_id, free: m.sample.memoryAvailable };
  }
  return best?.id ?? null;
}

/**
 * What a foreground `cast resume` says for a session still waiting in the
 * work queue: it refuses, since starting it from the server as well as running
 * the CLI's own agent would bring the session up twice.
 */
export const QUEUED_RESUME_REFUSAL = "This session is waiting in the work queue. Press Start now on /resources, or run `cast queue` to see its place.";

/**
 * What `cast resume` prints for that refusal. QUEUED_RESUME_REFUSAL stays the
 * server's error text unchanged, since released CLIs recognise the refusal by it.
 */
export const QUEUED_RESUME_WORDS = "This session is waiting in the work queue. Press Start now in its conversation or on /resources, or run `cast queue` to see its place and why it waits.";

/** "1st", "2nd", "3rd", "11th": a place in the queue as words read it. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

/** "Queued · 2nd": a waiting session's reason, on its inbox card and under its `cast sessions` row. */
export function queuedWords(place: number | null): string {
  return place ? `Queued · ${ordinal(place)}` : "Queued";
}
