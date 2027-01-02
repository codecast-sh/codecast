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

/** A reading older than this still says an account is full until its reset, and says nothing of the room it has. */
export const ROOM_READ_MS = 24 * HOUR_MS;
export const isOldReading = (usage: Pick<CcUsage, "fetched_at">, now: number): boolean => now - usage.fetched_at > ROOM_READ_MS;

/** One reading of an account's two windows. */
export type MeterPoint = { at: number; week?: number; week_reset?: number; session?: number; session_reset?: number };

/** Points the whole pool spent per hour, and since when that was watched. */
export type PoolPace = { week: number; session: number; since: number };

export type Runway = {
  /** none: no account may carry sessions. empty: every one is known to be full
   *  now. unknown: none is known to have room, and some have no reading. short:
   *  the last one fills before a reset helps. lasts: room through the horizon.
   *  measuring: there is room, and too little history for a pace. */
  state: "none" | "empty" | "unknown" | "short" | "lasts" | "measuring";
  /** Accounts that count, how many of them are known to have room now, and how many have no reading that says. */
  accounts: number;
  with_room: number;
  unread: number;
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

type WindowReading = { at: number; percent: number; resets_at?: number };

/** One window's own readings. A provider sometimes answers with one window and
 *  not the other, so each is followed from its own last measured value. */
function readingsOf(points: readonly MeterPoint[], window: "week" | "session"): WindowReading[] {
  return points.flatMap((p) => {
    const percent = p[window], resets_at = window === "week" ? p.week_reset : p.session_reset;
    return percent === undefined ? [] : [{ at: p.at, percent, ...(resets_at !== undefined ? { resets_at } : {}) }];
  });
}

/** Points spent in one window since `from`: each rise, or all of a reading once the window before it has reset. */
function spentSince(readings: readonly WindowReading[], from: number): number {
  let sum = 0;
  for (let i = 1; i < readings.length; i++) {
    const [was, is] = [readings[i - 1]!, readings[i]!];
    if (is.at <= from) continue;
    const rise = was.resets_at != null && was.resets_at <= is.at ? is.percent : Math.max(0, is.percent - was.percent);
    // A gap in the readings that began before the day counts for its part inside it.
    sum += rise * (was.at >= from ? 1 : (is.at - from) / (is.at - was.at));
  }
  return sum;
}

/** A reading with the window it lacks as last measured: a limit the account is
 *  known to have still binds when one answer leaves it out. */
export function withKnownWindows(usage: CcUsage, points: readonly MeterPoint[]): CcUsage {
  const last = (window: "week" | "session") => {
    const r = readingsOf(points, window).at(-1);
    return r && { percent: r.percent, ...(r.resets_at !== undefined ? { resets_at: r.resets_at } : {}) };
  };
  const session = usage.session ?? last("session"), weekly = usage.weekly ?? last("week");
  return { ...usage, ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) };
}

/** The pool's pace over the last day, from each account's readings in time order. Null with too little history. */
export function poolPace(series: readonly (readonly MeterPoint[])[], now: number): PoolPace | null {
  const from = now - PACE_WINDOW_MS;
  const first = Math.min(...series.flatMap((s) => (s.length ? [s[0]!.at] : [])));
  const since = Math.max(from, first);
  if (!Number.isFinite(since) || now - since < MIN_PACE_SPAN_MS) return null;
  const hours = (now - since) / HOUR_MS;
  const perHour = (window: "week" | "session") => series.reduce((sum, points) => sum + spentSince(readingsOf(points, window), from), 0) / hours;
  return { week: perHour("week"), session: perHour("session"), since };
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
 * `usages` are the accounts that may carry sessions. One with no reading, or
 * an old one that shows room (isOldReading), is neither room nor full.
 */
export function accountRunway(usages: readonly (CcUsage | null | undefined)[], pace: PoolPace | null, now: number): Runway {
  // An account a limit turned away is full until then, whatever its meters say.
  const read = usages.flatMap((u) => (u && (u.session || u.weekly || (u.blocked_until ?? 0) > now) ? [{ tank: tankOf(u, now), old: isOldReading(u, now) }] : []));
  const known = read.flatMap(({ tank, old }) => (old && hasRoom(tank, now) ? [] : [tank]));
  const tanks = known.filter((t) => t.week !== undefined || t.session !== undefined);
  const with_room = known.filter((t) => hasRoom(t, now)).length;
  const unread = usages.length - known.length;
  const base = { accounts: usages.length, with_room, unread, line: [] };
  if (!usages.length) return { ...base, state: "none" };
  if (!with_room) {
    // Nothing is spent while nothing has room, so the wait ends at the first account whose full windows have all reset.
    const back = known.map((t) => Math.max(
      t.blocked,
      (t.week ?? 0) >= FULL ? t.weekReset ?? Infinity : 0,
      (t.session ?? 0) >= FULL ? t.sessionReset ?? Infinity : 0,
    ));
    const room_at = Math.min(...back);
    const reset = Number.isFinite(room_at) ? { room_at } : {};
    // An account that stopped answering while others are read holds no warning back. One never read might have room.
    const unsure = read.length < usages.length || (unread > 0 && read.every((r) => r.old));
    return unsure ? { ...base, state: "unknown", ...reset } : { ...base, state: "empty", dry_at: now, ...reset };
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

/** Whether a person should add an account: nothing has room, or nothing will before a reset helps. Not on a guess: an unread account may have room. */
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

/** The accounts that count, most known room first, then those not read lately,
 *  then the full ones; the rest last. By the room accountRunway counts, so a
 *  window that has reset since a recent reading is empty here too. */
export function byRoom(accounts: readonly PoolAccount[], now: number): PoolAccount[] {
  const rank = ({ state, usage: u }: PoolAccount): number => {
    if (state !== "usable") return 102;
    if (!u || !(u.session || u.weekly || (u.blocked_until ?? 0) > now)) return 100;
    const t = tankOf(u, now);
    if (!hasRoom(t, now)) return 101;
    return isOldReading(u, now) ? 100 : fill(t);
  };
  return [...accounts].sort((a, b) => rank(a) - rank(b));
}

export function poolRunway(pool: Pick<ProviderPool, "accounts" | "pace">, now: number): Runway {
  return accountRunway(pool.accounts.filter((a) => a.state === "usable").map((a) => a.usage), pool.pace, now);
}
