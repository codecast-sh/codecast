// The Completed timeline under /priorities' sections, as a pure function both
// apps draw (the phone's Metro bundle reads this file: relative imports
// only). It holds every completed priority (lib/priorityFilters isCompleted)
// the filters leave and the person has not hidden (archived), across
// workspaces and people, newest first, grouped by the viewer's local week
// (Sunday to Saturday, numbered as the calendar does: week 1 holds Jan 1),
// with the header's finishes per day over the last seven.
import type { PriorityRow } from "./priorities";
import { completedRows, noKinds, type KindsOf, type PriorityFilters } from "./priorityFilters";

export type TimelineEntry = {
  row: PriorityRow;
  /** When it completed (completedAt). */
  at: number;
  /** Whole days from first seen to completed. */
  days: number;
};

/** The header's counts (components/priorities/timelineParts TimelineHeader). */
export type TimelineCounts = {
  /** Completions per local day, the last seven, oldest first and today last. */
  last7: number[];
};

/** A local week, Sunday to Saturday. */
export type TimelineWeek = {
  /** Its Sunday, `YYYY-MM-DD`. */
  key: string;
  /** "W50: Dec 6 – 12", "W49: Nov 29 – Dec 5", "W1: Dec 27 – Jan 2" ("W50, 2025: Dec 7 – 13" in another year). */
  label: string;
  entries: TimelineEntry[];
};

export type CompletedTimeline = TimelineCounts & {
  /** Newest week first, each week's entries newest first. */
  weeks: TimelineWeek[];
  /** Every entry drawn. */
  count: number;
};

const DAY = 86_400_000;
/** How long a completed priority counts as recently shipped: a week. */
const RECENT = 7 * DAY;
/** Whether a History entry starts open: every one under View options' Expand history, the last week's under Expand
 *  recent history, except one the person closed unfinished (its leftovers are not worth following up). */
export const startsOpen = (e: Pick<TimelineEntry, "at" | "row">, now: number, view: { completedOpen: boolean; recentOpen: boolean }): boolean =>
  view.completedOpen || (view.recentOpen && now - e.at < RECENT && !e.row.abandoned);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** When a priority completed: its done_at (when its work stopped), else its last activity. */
export function completedAt(row: Pick<PriorityRow, "done_at" | "last_active_at">): number {
  return row.done_at ?? row.last_active_at;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
/** The local day of `ts` in `tz` (the device's zone when absent), `YYYY-MM-DD`. */
export function dayKeyIn(ts: number, tz?: string): string {
  const k = tz ?? "";
  let f = formatters.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit", ...(tz ? { timeZone: tz } : {}) });
    formatters.set(k, f);
  }
  const parts = Object.fromEntries(f.formatToParts(ts).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** A day key's calendar date, as UTC noon (day arithmetic on keys never meets a zone's clock change). */
const keyDate = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
};
const shiftKey = (key: string, days: number) => new Date(keyDate(key).getTime() + days * DAY).toISOString().slice(0, 10);

/** A day's heading, against today's key. */
export function dayLabel(key: string, today: string): string {
  const d = keyDate(key);
  const date = `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  if (key === today) return `Today · ${date}`;
  if (key === shiftKey(today, -1)) return "Yesterday";
  return key.slice(0, 4) === today.slice(0, 4) ? date : `${date}, ${key.slice(0, 4)}`;
}

/** A day key's Sunday. */
const sundayOf = (key: string) => shiftKey(key, -keyDate(key).getUTCDay());

/**
 * The calendar's number for the week starting on a Sunday: weeks start on
 * Sunday and week 1 holds Jan 1, so a week that spans New Year is the new
 * year's W1. Counted from its Saturday, which is always in the week's own year.
 */
export function weekNumber(sunday: string): number {
  const d = keyDate(shiftKey(sunday, 6));
  const jan1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1, 12));
  const dayOfYear = Math.round((d.getTime() - jan1.getTime()) / DAY);
  return Math.floor((dayOfYear + jan1.getUTCDay()) / 7) + 1;
}

/** A week's heading from its Sunday, against today's key: "W50: Dec 6 – 12", across months "W49: Nov 29 – Dec 5"; another year's names it. */
export function weekLabel(sunday: string, today: string): string {
  const start = keyDate(sunday);
  const end = keyDate(shiftKey(sunday, 6));
  const from = `${MONTHS[start.getUTCMonth()]} ${start.getUTCDate()}`;
  const to = end.getUTCMonth() === start.getUTCMonth() ? `${end.getUTCDate()}` : `${MONTHS[end.getUTCMonth()]} ${end.getUTCDate()}`;
  const weekYear = shiftKey(sunday, 6).slice(0, 4);
  const year = weekYear === today.slice(0, 4) ? "" : `, ${weekYear}`;
  return `W${weekNumber(sunday)}${year}: ${from} – ${to}`;
}

/** Whole days an open priority has run, from first seen to now (a completed one's `days` counts to when it finished). */
export function ongoingDays(row: Pick<PriorityRow, "first_seen_at">, now: number): number {
  return Math.max(0, Math.floor((now - row.first_seen_at) / DAY));
}

/** "<1 day", "1 day", "6 days". */
export function durationLabel(days: number): string {
  return days < 1 ? "<1 day" : days === 1 ? "1 day" : `${days} days`;
}

/**
 * The timeline for these filters (every facet but status applies; a status
 * filter shows it only when it names Completed, lib/priorityFilters
 * completedRows). `now` and `tz` place each completion on a local day.
 */
export function completedTimeline(
  rows: readonly PriorityRow[],
  filters: PriorityFilters,
  hidden: readonly string[],
  kindsOf: KindsOf = noKinds,
  now: number = Date.now(),
  tz?: string,
): CompletedTimeline {
  // One the person hid from the timeline (archived) is left out.
  const entries: Array<TimelineEntry & { key: string }> = completedRows(rows, filters, hidden, kindsOf).filter((row) => !row.archived).map((row) => {
    const at = completedAt(row);
    return {
      row,
      at,
      key: dayKeyIn(at, tz),
      days: Math.max(0, Math.floor((at - row.first_seen_at) / DAY)),
    };
  });
  entries.sort((a, b) => b.at - a.at || a.row.title.localeCompare(b.row.title));
  const { days, ...counts } = byDay(entries, now, tz);
  const today = dayKeyIn(now, tz);
  const weeks: TimelineWeek[] = [];
  for (const day of days) {
    const key = sundayOf(day.key);
    const last = weeks[weeks.length - 1];
    if (last?.key === key) last.entries.push(...day.entries);
    else weeks.push({ key, label: weekLabel(key, today), entries: [...day.entries] });
  }
  return { ...counts, weeks };
}

/** Entries (newest first, each with its local day `key`) grouped under their days, with the header's counts. */
function byDay<E extends { key: string }>(entries: readonly E[], now: number, tz?: string): TimelineCounts & { count: number; days: Array<{ key: string; label: string; entries: Array<Omit<E, "key">> }> } {
  const today = dayKeyIn(now, tz);
  const days: Array<{ key: string; label: string; entries: Array<Omit<E, "key">> }> = [];
  for (const { key, ...entry } of entries) {
    const last = days[days.length - 1];
    if (last?.key === key) last.entries.push(entry);
    else days.push({ key, label: dayLabel(key, today), entries: [entry] });
  }
  const week = Array.from({ length: 7 }, (_, i) => shiftKey(today, i - 6));
  const perDay = new Map(days.map((d) => [d.key, d.entries.length]));
  return {
    days,
    count: entries.length,
    last7: week.map((k) => perDay.get(k) ?? 0),
  };
}

/** When a done item finished: a task when it closed (else its last update), anything else its last activity. */
const doneAt = (i: { kind?: string; last_active_at: number; closed_at?: number | null }): number => (i.kind === "task" ? i.closed_at ?? i.last_active_at : i.last_active_at);

/** One session's pushes on one local day that no row of its own carries: a "Shipped from" entry, at its newest push. */
export type ShipGroup<S> = { key: string; session: string; at: number; ships: S[] };

/**
 * Where a page's pushes (newest first) sit on its History: under their
 * session's own History row when that session finished on the push's local
 * day (`under`, by session id), else in one entry per session per day.
 */
export function placeShips<S extends { session: { id: string }; at: number }, I extends { kind?: string; id: string; last_active_at: number; closed_at?: number | null }>(
  ships: readonly S[],
  done: readonly I[],
  tz?: string,
): { under: Map<string, S[]>; groups: Array<ShipGroup<S>> } {
  const doneDay = new Map(done.filter((i) => i.kind === "session").map((i) => [i.id, dayKeyIn(doneAt(i), tz)]));
  const under = new Map<string, S[]>();
  const byDay = new Map<string, ShipGroup<S>>();
  for (const s of ships) {
    const day = dayKeyIn(s.at, tz);
    if (doneDay.get(s.session.id) === day) {
      const list = under.get(s.session.id);
      if (list) list.push(s); else under.set(s.session.id, [s]);
      continue;
    }
    const key = `${s.session.id}:${day}`;
    const g = byDay.get(key);
    if (g) g.ships.push(s);
    else byDay.set(key, { key, session: s.session.id, at: s.at, ships: [s] });
  }
  return { under, groups: [...byDay.values()] };
}

/**
 * A priority page's History: its completed items (as itemsTimeline places
 * them), the calls that changed it, its progress events (estimates and goal
 * changes) and the pushes no row of their own carries (placeShips groups),
 * each on the day it reached the priority, newest first under their local
 * days; at one moment, a progress event after what it follows. The header's
 * bars count the completed items alone.
 */
export function pageTimeline<I extends { kind?: string; last_active_at: number; closed_at?: number | null }, C extends { at: number }, P extends { at: number } = never, G extends { at: number } = never>(
  done: readonly I[],
  calls: readonly C[],
  now: number = Date.now(),
  tz?: string,
  progress: readonly P[] = [],
  shipped: readonly G[] = [],
): TimelineCounts & { count: number; days: Array<{ key: string; label: string; entries: Array<{ item?: I; call?: C; progress?: P; shipped?: G }> }> } {
  const dated: Array<{ item?: I; call?: C; progress?: P; shipped?: G; at: number; seq: number }> = [
    ...done.map((item) => ({ item, at: doneAt(item), seq: 0 })),
    ...calls.map((call) => ({ call, at: call.at, seq: 0 })),
    // Oldest first as they come: a goal change and the estimate written with it keep that order, newest on top.
    ...progress.map((p, i) => ({ progress: p, at: p.at, seq: i })),
    ...shipped.map((g) => ({ shipped: g, at: g.at, seq: 0 })),
  ];
  const entries = dated.sort((a, b) => b.at - a.at || b.seq - a.seq).map(({ at, seq: _seq, ...entry }) => ({ ...entry, key: dayKeyIn(at, tz) }));
  return { ...byDay(entries, now, tz), last7: itemsTimeline(done, now, tz).last7 };
}

/** A priority page's completed items as a timeline: newest first under their local days, each on the day it finished (doneAt). Both apps. */
export function itemsTimeline<I extends { kind?: string; last_active_at: number; closed_at?: number | null }>(done: readonly I[], now: number = Date.now(), tz?: string): TimelineCounts & { count: number; days: Array<{ key: string; label: string; entries: Array<{ item: I }> }> } {
  const entries = [...done].sort((a, b) => doneAt(b) - doneAt(a)).map((item) => ({ item, key: dayKeyIn(doneAt(item), tz) }));
  return byDay(entries, now, tz);
}
