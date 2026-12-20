// The one way to say "this user's Lock Screen picture may have changed".
//
// Kept apart from liveActivity.ts so the write sites that call it (a status
// change in managedSessions, a pinned state in conversations, a kill) import
// nothing heavier than the api reference: the refresh itself pulls in the
// verdict derivation and the whole notifications module.
//
// The refresh is ONE job per user. The row carries the due stamp of the job
// that owns the next fire; a fire whose stamp no longer matches stands down.
// Urgent (a status changed) fires within a second and supersedes whatever was pending,
// except while the relay holds sends (relayHoldUntil), when it runs an early
// look that leaves the pending fire in place; routine (a title moved, a sweep)
// fires no sooner than the push interval, and yields to a pending fire that is
// already due at or before then.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "./hash";
import { LIVE_ACTIVITY_PUSH_INTERVAL_MS } from "@codecast/shared/contracts";

/**
 * Whether this user's phone may show the Lock Screen and Dynamic Island strip.
 * The master "Push Notifications" switch gates it like every other push (the
 * same `notifications_enabled` truthiness the push senders read), and the
 * Lock Screen switch beneath it can turn it off alone. Before this the strip
 * read only the second, which the settings page hides once the master is off,
 * so a person who turned notifications off still got the strip and its alert.
 */
export function liveActivityEnabled(
  user: { notifications_enabled?: boolean; notification_preferences?: { live_activity?: boolean } } | null | undefined,
): boolean {
  return !!user?.notifications_enabled && user.notification_preferences?.live_activity !== false;
}

/**
 * How long an urgent refresh waits before it fires. The wait keeps the stamp
 * on the row, so every status write inside it finds a refresh already coming
 * and schedules nothing. Firing at once cleared the stamp within milliseconds
 * and re-armed the sweep further out, which an urgent ask always supersedes:
 * a daemon reporting fifty sessions in 100 ms wrote the phone row twice per
 * report, and the status writes reading it failed on OCC after every retry
 * (193 updateAgentStatus failures in 6h, 2026-12-20).
 */
export const LIVE_ACTIVITY_URGENT_COALESCE_MS = 1_000;

// Users already given a refresh in this transaction (a heartbeat batch can
// move several of one user's sessions at once).
const requestedIn = new WeakMap<object, Set<string>>();

/**
 * Ask for a refresh from a status write. It reads the phone row and never
 * writes it, so status transactions never conflict with one another over it;
 * the write happens in requestRefresh, which runs only when a refresh would
 * actually be scheduled. Nearly every request found none needed (no phone, or
 * a sooner refresh already pending: 3,922 of 3,922 in an hour, 2026-10-23).
 */
export async function scheduleLiveActivityRefresh(
  ctx: { db: any; scheduler: any },
  userId: Id<"users">,
  opts: { urgent?: boolean; delayMs?: number } = {},
): Promise<void> {
  if (refreshDueAt(await liveActivityRow(ctx, userId), opts, Date.now()) === null) return;
  const requested = requestedIn.get(ctx.db) ?? new Set<string>();
  if (requested.has(String(userId))) return;
  requestedIn.set(ctx.db, requested.add(String(userId)));
  await ctx.scheduler.runAfter(0, internal.liveActivity.requestRefresh, { user_id: userId, ...opts });
}

export async function coalesceLiveActivityRefresh(
  ctx: { db: any; scheduler: any },
  userId: Id<"users">,
  opts: { urgent?: boolean; delayMs?: number } = {},
): Promise<boolean> {
  const row = await liveActivityRow(ctx, userId);
  const now = Date.now();
  const due = refreshDueAt(row, opts, now);
  if (due === null) return false;
  if (opts.urgent && relayHoldUntil(row) > now) {
    // An early look: no due, so it owns no fire and leaves the stamp alone.
    await ctx.scheduler.runAfter(0, internal.liveActivity.refresh, { user_id: userId });
    return true;
  }
  await ctx.db.patch(row._id, { refresh_due_at: due });
  await ctx.scheduler.runAfter(due - now, internal.liveActivity.refresh, { user_id: userId, due });
  return true;
}

function liveActivityRow(ctx: { db: any }, userId: Id<"users">) {
  return ctx.db
    .query("live_activities")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .first();
}

/**
 * The moment the push relay would next let this row send, or 0 when it would
 * send now. The relay holds an update to a bound activity until the push
 * interval has passed (coalesceUrgent in resolveLiveActivityPush), and a
 * refused send holds every send until its retry time. An urgent ask inside the
 * hold used to supersede the fire already pending for that moment: a request
 * write, then a refresh that cleared the stamp, decided to wait and re-armed
 * it, three writes to the phone row every status transaction reads for each
 * status change. One row took 13,500 writes in 7h and failed 65 daemon status
 * reports in one minute on OCC (2026-12-19). Inside the hold an urgent ask now
 * runs an early look instead (coalesceLiveActivityRefresh), which writes only
 * when it has something to send, so an end still goes out at once.
 */
export function relayHoldUntil(row: any): number {
  if (!relayConfigured()) return 0;
  const bound = !!row.activity_id && !!row.activity_token;
  const interval = bound && row.last_push_at ? row.last_push_at + LIVE_ACTIVITY_PUSH_INTERVAL_MS : 0;
  return Math.max(interval, row.retry_after_at ?? 0);
}

// The same test as pushRelayConfig (lib/pushRelay), read here so the status
// writers importing this file stay under their entryClosure file caps.
const relayConfigured = () => !!process.env.PUSH_RELAY_URL?.trim() && !!process.env.PUSH_RELAY_TOKEN?.trim();

/** When a new refresh should fire, or null when none is needed. */
function refreshDueAt(row: any, opts: { urgent?: boolean; delayMs?: number }, now: number): number | null {
  // No phone has ever registered: nothing to address, and nothing to schedule.
  if (!row) return null;
  if (!row.push_to_start_token && !row.activity_id && !row.pending_end) return null;
  // The relay sends to production only, so the refresh does nothing for any
  // other row (relay_sandbox). Arming one anyway stamped the row and the fire
  // cleared it, two writes to the row every status transaction reads for each
  // status change: one sandbox phone failed 65 daemon status reports on OCC in
  // a minute when every daemon restarted at once (2026-12-19 12:09 UTC).
  if (relayConfigured() && row.environment !== "production") return null;
  const due = now + (opts.urgent ? LIVE_ACTIVITY_URGENT_COALESCE_MS : Math.max(0, opts.delayMs ?? LIVE_ACTIVITY_PUSH_INTERVAL_MS));
  const pending = row.refresh_due_at;
  if (pending !== undefined && pending <= due) return null;
  return due;
}

// ── Refused relay sends ─────────────────────────────────────────────────────
//
// The refresh records what it sends before the send runs. A push relay refuses
// routinely (a budget's 429, a limiter's 503, 401/403, 400), so a refusal is
// undone here and the refresh retries it, a bounded number of times.

export const LIVE_ACTIVITY_MAX_SEND_ATTEMPTS = 5;
/** How long an end handed to the push action holds its marker before it counts as lost. */
export const LIVE_ACTIVITY_END_LEASE_MS = 60_000;

/** Ms left on an end's lease, or 0 when it is due (never sent, or the action died). */
export const endLeaseLeftMs = (marker: { in_flight_at?: number } | undefined, now: number) =>
  marker?.in_flight_at === undefined ? 0 : Math.max(0, marker.in_flight_at + LIVE_ACTIVITY_END_LEASE_MS - now);
const MAX_RETRY_DELAY_MS = 3_600_000;
// One exhausted shared budget hands every account the same Retry-After.
const RETRY_JITTER = 0.2;

export type LiveActivitySend = {
  user_id: Id<"users">;
  event: "start" | "update" | "end";
  token: string;
  activity_id?: string;
  state_key?: string;
  /** The status key the phone had before an update, restored if it is refused. */
  prev_status_key?: string;
  retry_count?: number;
};

// A digest: the row keeps no second copy of the token or of the state.
const retryKey = (event: string, token: string, stateKey: string) => sha256Hex(`${event}:${token}:${stateKey}`);

/** The attempts already spent on exactly this send. */
export async function liveActivityAttempts(row: any, event: string, token: string, stateKey: string) {
  const key = await retryKey(event, token, stateKey);
  return { retry_key: key, retry_count: row.retry_key === key ? ((row.retry_count as number | undefined) ?? 0) : 0 };
}

const NO_RETRY = { retry_key: undefined, retry_count: undefined, retry_after_at: undefined };

const isPendingEnd = (row: any, send: LiveActivitySend) =>
  row.pending_end?.token === send.token && row.pending_end.activity_id === send.activity_id;

/** A send that landed after a refusal, or an end: forget what was kept for it. */
export async function settleLiveActivitySend(ctx: { db: any }, send: LiveActivitySend): Promise<void> {
  const row = await liveActivityRow(ctx, send.user_id);
  if (!row) return;
  if (send.event === "end") {
    if (isPendingEnd(row, send)) await ctx.db.patch(row._id, { pending_end: undefined, updated_at: Date.now() });
  } else if (row.last_state_key === send.state_key) {
    await ctx.db.patch(row._id, { ...NO_RETRY, updated_at: Date.now() });
  }
}

/** A refused send: make the refresh able to send it again, and arm one. An end
 *  counts its attempts on its own marker, so a start or update sent beside it
 *  keeps its own count. */
export async function recordRefusedLiveActivitySend(
  ctx: { db: any; scheduler: any },
  send: LiveActivitySend & { retry_after_ms?: number; final?: boolean },
): Promise<void> {
  const row = await liveActivityRow(ctx, send.user_id);
  if (!row) return;
  const end = send.event === "end" ? row.pending_end : undefined;
  // Superseded: a newer picture or a newer end owns the row now.
  if (send.event === "end" ? !isPendingEnd(row, send) : row.last_state_key !== send.state_key) return;
  // A refusal that would only repeat spends the whole bound at once.
  const count = send.final ? LIVE_ACTIVITY_MAX_SEND_ATTEMPTS : (end ? end.attempts : (send.retry_count ?? 0)) + 1;
  const spent = count >= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS;
  const wait = Math.min(Math.max(send.retry_after_ms ?? 0, LIVE_ACTIVITY_PUSH_INTERVAL_MS), MAX_RETRY_DELAY_MS);
  const delayMs = Math.round(wait * (1 + Math.random() * RETRY_JITTER));
  await ctx.db.patch(row._id, {
    retry_after_at: Date.now() + delayMs,
    // The wake-up armed for an end's lease is moot now; the retry time replaces it.
    ...(spent ? {} : { refresh_due_at: undefined }),
    ...(send.event === "end"
      ? { pending_end: spent ? undefined : { ...end, attempts: count, in_flight_at: undefined } }
      : {
          retry_key: await retryKey(send.event, send.token, send.state_key ?? ""),
          retry_count: count,
          last_state_key: undefined,
          // The phone never got this picture, so the next one is compared with
          // what it does have and an urgent change stays urgent.
          ...(send.event === "update" ? { last_status_key: send.prev_status_key } : {}),
        }),
    updated_at: Date.now(),
  });
  if (!spent) await coalesceLiveActivityRefresh(ctx, send.user_id, { delayMs });
}
