// When a pool of accounts runs out at the pace of the last day. Pure, and the
// one answer the web's accounts view, the blocked banner and `cast usage --all`
// give (convex/usageHistory.ts stores the readings and measures the pace).
//
// Everything is counted in percentage points of one account's window, the only
// unit a provider reports, so a pool of unlike plans is an estimate: a point on
// a larger plan is more work. Spend past the plan (extra usage credits) is
// money, not room, and is left out.
import { isWindowRolled, livePercent, type CcUsage } from "./usageLimits";

const HOUR_MS = 3600_000;
const SESSION_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

/** The pace is measured over this much history. */
export const PACE_WINDOW_MS = 24 * HOUR_MS;
/** With less history than this there is no pace to speak of. */
export const MIN_PACE_SPAN_MS = 3 * HOUR_MS;
/** How far ahead the pool is played forward: every week has reset once by then. */
export const RUNWAY_HORIZON_MS = WEEK_MS;
/** A wait shorter than this between the last account filling and the next reset is not worth a word. */
export const MIN_DRY_MS = 30 * 60_000;
const STEP_MS = 10 * 60_000;
/** A provider words one window's reset a little differently on each read. */
const SAME_RESET_MS = 10 * 60_000;

/** One reading of an account's two windows. */
export type MeterPoint = { at: number; week?: number; week_reset?: number; session?: number; session_reset?: number };

/** Points the whole pool spent per hour, and since when that was watched. */
export type PoolPace = { week: number; session: number; since: number };

export type Runway = {
  /** none: no account may carry sessions. empty: none has room now. short: the
   *  last one fills before a reset helps. lasts: room through the horizon.
   *  measuring: there is room, and too little history for a pace. */
  state: "none" | "empty" | "short" | "lasts" | "measuring";
  /** Accounts that count, and how many of them have room now. */
  accounts: number;
  with_room: number;
  /** When no account has room (now, for `empty`). */
  dry_at?: number;
  /** The first reset after that which gives an account room. Unknown when no reset time is known. */
  room_at?: number;
  /** The pool's mean weekly use from now on, hourly: the graph's projection. */
  line: { at: number; used: number }[];
};

export function meterPoint(usage: CcUsage): MeterPoint {
  const { session, weekly } = usage;
  return {
    at: usage.fetched_at,
    ...(weekly ? { week: weekly.percent, ...(weekly.resets_at != null ? { week_reset: weekly.resets_at } : {}) } : {}),
    ...(session ? { session: session.percent, ...(session.resets_at != null ? { session_reset: session.resets_at } : {}) } : {}),
  };
}

const sameReset = (a?: number, b?: number) => a === b || (a != null && b != null && Math.abs(a - b) <= SAME_RESET_MS);

/** Whether a reading says anything the one before it did not. */
export function meterMoved(before: MeterPoint | undefined, next: MeterPoint): boolean {
  return !before || before.week !== next.week || before.session !== next.session ||
    !sameReset(before.week_reset, next.week_reset) || !sameReset(before.session_reset, next.session_reset);
}

/** Points spent between two readings of one window: the rise, or all of the new reading once the window has reset. */
function spent(was: number | undefined, wasReset: number | undefined, is: number | undefined, at: number): number {
  if (is === undefined || was === undefined) return 0;
  return wasReset != null && wasReset <= at ? is : Math.max(0, is - was);
}

/** The pool's pace over the last day, from each account's readings in time order. Null with too little history. */
export function poolPace(series: readonly (readonly MeterPoint[])[], now: number): PoolPace | null {
  const from = now - PACE_WINDOW_MS;
  const first = Math.min(...series.flatMap((s) => (s.length ? [s[0]!.at] : [])));
  const since = Math.max(from, first);
  if (!Number.isFinite(since) || now - since < MIN_PACE_SPAN_MS) return null;
  let week = 0, session = 0;
  for (const points of series) {
    for (let i = 1; i < points.length; i++) {
      const [was, is] = [points[i - 1]!, points[i]!];
      if (is.at <= from) continue;
      // A gap in the readings that began before the day counts for its part inside it.
      const share = was.at >= from ? 1 : (is.at - from) / (is.at - was.at);
      week += share * spent(was.week, was.week_reset, is.week, is.at);
      session += share * spent(was.session, was.session_reset, is.session, is.at);
    }
  }
  const hours = (now - since) / HOUR_MS;
  return { week: week / hours, session: session / hours, since };
}

/** An account's weekly use at a moment, by its last reading before it. Null before its first. */
export function weekUsedAt(points: readonly MeterPoint[], at: number): number | null {
  let last: MeterPoint | undefined;
  for (const p of points) {
    if (p.at > at) break;
    if (p.week !== undefined) last = p;
  }
  return last ? livePercent({ percent: last.week!, resets_at: last.week_reset }, at) : null;
}

const mean = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;

/** The pool's mean weekly use, hourly over `span` up to now, over the accounts read by then. */
export function poolLine(series: readonly (readonly MeterPoint[])[], now: number, span: number): { at: number; used: number }[] {
  const out: { at: number; used: number }[] = [];
  for (let at = now - span; at <= now; at += HOUR_MS) {
    const used = series.flatMap((s) => weekUsedAt(s, at) ?? []);
    if (used.length) out.push({ at, used: mean(used) });
  }
  return out;
}

type Tank = { week?: number; weekReset?: number; session?: number; sessionReset?: number; blocked: number };
const FULL = 100 - 1e-6;

function tankOf(usage: CcUsage, now: number): Tank {
  const open = (w?: { percent: number; resets_at?: number }) => (w && !isWindowRolled(w, now) ? w.resets_at : undefined);
  return {
    week: usage.weekly && livePercent(usage.weekly, now), weekReset: open(usage.weekly),
    session: usage.session && livePercent(usage.session, now), sessionReset: open(usage.session),
    blocked: usage.blocked_until ?? 0,
  };
}
const fill = (t: Tank) => Math.max(t.week ?? 0, t.session ?? 0);
const hasRoom = (t: Tank, at: number) => t.blocked <= at && fill(t) < FULL;

function resetDue(t: Tank, at: number): void {
  if (t.weekReset != null && t.weekReset <= at) { t.week = 0; t.weekReset = t.weekReset + WEEK_MS; }
  // A 5 hour window opens with its next use.
  if (t.sessionReset != null && t.sessionReset <= at) { t.session = 0; t.sessionReset = undefined; }
}

/**
 * Plays the pool forward at `pace`: each step's work goes to the account with
 * the most room, as switching does, and every window empties at its reset.
 * `usages` are the accounts that may carry sessions; one never read counts as
 * an account and not as room.
 */
export function accountRunway(usages: readonly (CcUsage | null | undefined)[], pace: PoolPace | null, now: number): Runway {
  const tanks = usages.flatMap((u) => (u && (u.session || u.weekly) ? [tankOf(u, now)] : []));
  const with_room = tanks.filter((t) => hasRoom(t, now)).length;
  const base = { accounts: usages.length, with_room, line: [] };
  if (!usages.length) return { ...base, state: "none" };
  if (!with_room) {
    // Nothing is spent while nothing has room, so the wait ends at the first account whose full windows have all reset.
    const back = tanks.map((t) => Math.max(
      t.blocked,
      (t.week ?? 0) >= FULL ? t.weekReset ?? Infinity : 0,
      (t.session ?? 0) >= FULL ? t.sessionReset ?? Infinity : 0,
    ));
    const room_at = Math.min(...back);
    return { ...base, state: "empty", dry_at: now, ...(Number.isFinite(room_at) ? { room_at } : {}) };
  }
  if (!pace) return { ...base, state: "measuring" };

  const line: Runway["line"] = [];
  const stepWeek = (pace.week * STEP_MS) / HOUR_MS, stepSession = (pace.session * STEP_MS) / HOUR_MS;
  let dry: number | undefined;
  let found: { dry_at: number; room_at?: number } | undefined;
  for (let at = now; at <= now + RUNWAY_HORIZON_MS; at += STEP_MS) {
    for (const t of tanks) resetDue(t, at);
    const weeks = tanks.flatMap((t) => t.week ?? []);
    if ((at - now) % HOUR_MS === 0 && weeks.length) line.push({ at, used: mean(weeks) });
    const open = tanks.filter((t) => hasRoom(t, at));
    if (!open.length) dry ??= at;
    else if (dry !== undefined) {
      if (!found && at - dry >= MIN_DRY_MS) found = { dry_at: dry, room_at: at };
      dry = undefined;
    }
    for (let left = 1; left > 1e-6 && open.length; ) {
      const t = open.reduce((a, b) => (fill(b) < fill(a) ? b : a));
      const part = Math.min(
        left,
        t.week !== undefined && stepWeek > 0 ? (100 - t.week) / stepWeek : Infinity,
        t.session !== undefined && stepSession > 0 ? (100 - t.session) / stepSession : Infinity,
      );
      if (t.week !== undefined) t.week += part * stepWeek;
      if (t.session !== undefined) {
        t.session += part * stepSession;
        if (stepSession > 0) t.sessionReset ??= at + SESSION_MS;
      }
      left -= part;
      if (!hasRoom(t, at)) open.splice(open.indexOf(t), 1);
    }
  }
  if (!found && dry !== undefined) found = { dry_at: dry };
  return found ? { ...base, state: "short", ...found, line } : { ...base, state: "lasts", line };
}

/** Whether a person should add an account: nothing has room, or nothing will before a reset helps. */
export const needsAccount = (r: Pick<Runway, "state">): boolean => r.state === "empty" || r.state === "short";

/** What one provider's pool says to every client (convex usageHistory.pool). */
export type PoolAccount = {
  key: string;
  /** The login, or the sharer's name for it when they hide theirs. */
  label: string;
  /** usable: counts as room while its windows have some. The rest never do. */
  state: "usable" | "reserved" | "signed_out" | "refused";
  reserved_for?: string;
  plan?: string;
  usage?: CcUsage | null;
};
export type ProviderPool = {
  provider: "claude" | "codex";
  accounts: PoolAccount[];
  pace: PoolPace | null;
  line: { at: number; used: number }[];
};

export function poolRunway(pool: Pick<ProviderPool, "accounts" | "pace">, now: number): Runway {
  return accountRunway(pool.accounts.filter((a) => a.state === "usable").map((a) => a.usage), pool.pace, now);
}
