// What a stopped change run needs next (owedChanges.ts), decided from facts alone. A leaf: no reads, no writes.
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { deviceDisplayName, isConditionReservation, isReservedDevice } from "@codecast/shared/contracts";
import { roomOf } from "@codecast/shared/contracts/workQueue";
import type { MeteredDevice } from "./deviceUsage";
import { conditionOver, RESTART_MIN_DISK_BYTES } from "./machineCondition";
import { endedGivenUp } from "@codecast/shared/changeLifecycle";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

/** How often a waiting change is looked at again. */
export const LOOK_AGAIN_MS = 10 * MINUTE;
/** How long a stop is left to the change's session before its time starts, and before one that heard nothing yet is told: the one that stopped a run is often about to start its replacement. */
export const ASK_AFTER_MS = 15 * MINUTE;
/** How long a session has, from when it was told, before a new one takes the change over. */
export const SESSION_WAIT_MS = 2 * HOUR;
/** How long a change stays stopped before the person who asked for it hears of it. */
export const PERSON_AFTER_MS = 4 * HOUR;

/** What the session that cancels a run says happens to its change (`cast workflow cancel --then`). */
export type CancelThen = "requeue" | "replaced" | "unsaid" | "person";

/** Whether a stopped run starts again by itself: only one stopped for room, and once per cause. */
export const restartsItself = (f: { then?: CancelThen | null; restarts?: number }): boolean => f.then === "requeue" && !f.restarts;

/** What an owed change waits for, as its record keeps it. */
export type OwedStep = "restart" | "blocked" | "session" | "takeover";

type OwedDevice = MeteredDevice & { device_id: string; last_seen: number; reserved_for?: string | null; line_hold?: { why: string } | null; label?: string; queue_started_at?: number };
type OwedSample = NonNullable<Parameters<typeof conditionOver>[1]>;

/** Why a run may not start by itself on this machine now, or null when it may. What is not known counts as no. */
export function noRestartOn(device: OwedDevice | null, sample: OwedSample | null | undefined, now: number): string | null {
  if (!device) return "the machine it ran on is no longer connected";
  const name = deviceDisplayName(device as any);
  if (now - device.last_seen >= DEVICE_ONLINE_MS) return `${name} is offline`;
  // A note on its state gives way to readings that show it over, as at a first start.
  if (isReservedDevice(device) && !isConditionReservation(device)) return `${name} is reserved: ${device.reserved_for}`;
  if (device.line_hold) return `${name} is held: ${device.line_hold.why}`;
  if (roomOf({ ...device, reserved_for: undefined, online: true } as any, sample, now).state !== "room") return `${name} has too little free memory`;
  const disk = sample?.diskFreeBytes;
  if (disk === undefined) return `${name} does not report its free disk yet`;
  if (disk < RESTART_MIN_DISK_BYTES) return `${name} has ${Math.floor(disk / GB)} GB of free disk, a run needs ${RESTART_MIN_DISK_BYTES / GB}`;
  if (!conditionOver(device, sample, now)) return `${name} is not clear yet of what it was set aside for: ${device.reserved_for}`;
  return null;
}

export type OwedFacts = {
  now: number;
  since: number;
  /** What the cancelling session said; null for a run that stopped by itself. */
  then: CancelThen | null;
  /** Restarts this change already had for this stop's cause. */
  restarts: number;
  /** What the task still waits for, in words; empty when nothing does. */
  blockers: string[];
  /** noRestartOn's answer for the run's machine. */
  machine: string | null;
  /** The run's machine is no longer registered, so waiting for it would never end. */
  machine_gone: boolean;
  /** The change's own session can still be reached. */
  session: boolean;
  /** When a session was told of this stop, and whether one was already started to take the change over. */
  asked_at?: number;
  took_over?: boolean;
  /** The session that has it cannot run for longer than it is given (outOfUsage). */
  out_of_usage?: boolean;
  /** It stopped only because the landing line was long (waitedOut). */
  waited_out?: boolean;
};

/**
 * Whether a session is stopped at a usage limit that ends later than a session may take, and still is after the time its
 * account pool has to move it to another account. A weekly limit left ct-119501 with a session that could not run for a
 * week (2026-12-30). When no reset is known, a session stopped for as long as a session may take is out of usage too:
 * a date the server cannot read must not hold a change.
 */
export function outOfUsage(s: { pending_api_error_kind?: string; pending_api_error_at?: number; limit_resets?: number[]; session_limit?: { until: number } }, now: number): boolean {
  if (s.pending_api_error_kind !== "limit") return false;
  const stopped = now - (s.pending_api_error_at ?? now);
  const ends = Math.max(...(s.limit_resets ?? []), s.session_limit?.until ?? 0);
  return ends > now ? stopped >= ASK_AFTER_MS && ends - now > SESSION_WAIT_MS : stopped >= SESSION_WAIT_MS;
}

export type OwedMove =
  | { do: "restart" }
  /** `decides`: nothing starts after this by itself, so the person who asked is told it is theirs. */
  | { do: "wait"; step: OwedStep; why: string; decides?: true }
  | { do: "ask"; why: string }
  | { do: "take_over"; why: string };

/**
 * One look at an owed change. A blocker on its task comes first: it is the one way to hold a change, and nothing starts
 * under it. Two stops restart by themselves, once, on the machine that holds their work: a cancel that said "requeue",
 * which waits for that machine as long as it takes, and a landing line that was too long, once nobody took the change up,
 * which waits for it PERSON_AFTER_MS at most. Everything else goes to the change's session, once; when there is none, it is
 * out of usage, or it did nothing in time, one new session takes over. When that one is gone or did nothing in time too, a person decides.
 */
export function nextOwedMove(f: OwedFacts): OwedMove {
  if (f.blockers.length) return { do: "wait", step: "blocked", why: `Waits for ${f.blockers.join(", ")}` };
  // One new session per change, however many runs it takes: after that a person decides.
  const takeOver = (why: string): OwedMove => {
    // Asking for its turn again takes no session: one started for it could be out of usage too (ct-119501, 2026-12-30).
    if (f.waited_out && !f.restarts && !f.machine) return { do: "restart" };
    if (f.waited_out && !f.restarts && !f.machine_gone && f.now - f.since < PERSON_AFTER_MS) return { do: "wait", step: "restart", why: `Goes back in the landing line by itself once it can: ${f.machine}` };
    return f.took_over ? { do: "wait", step: "takeover", why: `${why}, and a new session already tried: a person decides`, decides: true } : { do: "take_over", why };
  };
  if (f.asked_at === undefined) {
    const requeue = restartsItself(f);
    if (requeue && !f.machine) return { do: "restart" };
    if (requeue && !f.machine_gone) return { do: "wait", step: "restart", why: `Restarts by itself once it can: ${f.machine}` };
    const why = requeue ? `It cannot restart where it ran: ${f.machine}` : "Its run stopped";
    if (!f.session) return takeOver(requeue ? why : "Its session is gone");
    if (f.now - f.since < ASK_AFTER_MS) return { do: "wait", step: "session", why: `${why}, and its session has it` };
    if (f.out_of_usage) return takeOver("Its session is out of usage");
    return { do: "ask", why };
  }
  if (f.out_of_usage) return takeOver("Its session is out of usage");
  if (f.now - f.asked_at >= SESSION_WAIT_MS) return takeOver("Its session did not ship it again");
  return { do: "wait", step: f.took_over ? "takeover" : "session", why: f.took_over ? "A new session has it" : "Its session was told to ship it again" };
}

/** The station a run goes on from when all that stopped it was the length of the landing line: the one its stop names
 *  (a pull request's goes back to `pr`, since Merge takes only this attempt's CI and review), else the one that waited
 *  there (land__ship before land__in_line). Null for any other stop. */
export function waitedOut(run: { current_node_id?: string | null }, graph: { nodes?: Array<{ id: string; resume?: string }>; edges?: Array<{ from: string; to: string }> } | null | undefined): string | null {
  const at = run.current_node_id;
  if (at?.split("__").pop() !== "in_line") return null;
  return graph?.nodes?.find((n) => n.id === at)?.resume ?? graph?.edges?.find((e) => e.to === at)?.from ?? null;
}

/** Whether the person who asked for the change should hear now: stopped long enough, not told yet, and held by nothing. */
export const personIsDue = (f: { now: number; since: number; told_at?: number; blockers: readonly string[] }): boolean =>
  f.told_at === undefined && !f.blockers.length && f.now - f.since >= PERSON_AFTER_MS;

/** Someone gave this run's change up: a person's stop, a cancel that said another change replaces it, or the driver's own
 *  "dropped" exit. */
export const givenUp = (run: { cancel_then?: string | null; current_node_id?: string | null }): boolean =>
  run.cancel_then === "person" || run.cancel_then === "replaced" || endedGivenUp(run);
