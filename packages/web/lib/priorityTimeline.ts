// The Completed timeline under /priorities' sections, as a pure function both
// apps draw (the phone's Metro bundle reads this file: relative imports
// only). It holds every completed priority (lib/priorityFilters isCompleted)
// the filters leave and the person has not hidden (archived), across
// workspaces and people, newest first, grouped by the viewer's local week
// (Sunday to Saturday, numbered as the calendar does: week 1 holds Jan 1),
// with the header's counts: this week, this month, and finishes per day over
// the last seven.
import type { PriorityRow } from "./priorities";
import { completedRows, noKinds, type KindsOf, type PriorityFilters } from "./priorityFilters";

export type TimelineEntry = {
  row: PriorityRow;
  /** When it completed (completedAt). */
  at: number;
  /** Whole days from first seen to completed. */
  days: number;
  /** Its critical tasks. */
  critical: number;
};

export type TimelineDay = {
  /** The local day, `YYYY-MM-DD`. */
  key: string;
  /** "Today · Fri Nov 28", "Yesterday", "Tue Nov 25" ("Tue Nov 25, 2025" in another year). */
  label: string;
  entries: TimelineEntry[];
};

/** The header's counts (components/priorities/timelineParts TimelineHeader). */
export type TimelineCounts = {
  /** Completed since Sunday, today included (the newest week heading's). */
  thisWeek: number;
  /** Completed this calendar month. */
  thisMonth: number;
  /** This month's name: "November". */
  month: string;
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
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** When a priority completed: its done_at (its last critical task's close), else its last activity. */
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

/** "<1 day", "1 day", "6 days". */
export function durationLabel(days: number): string {
  return days < 1 ? "<1 day" : days === 1 ? "1 day" : `${days} days`;
}

/** "1 critical task", "4 critical tasks". */
export const criticalLabel = (n: number) => `${n} critical task${n === 1 ? "" : "s"}`;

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
      critical: row.counts.critical_total,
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
  const sunday = sundayOf(today);
  return { ...counts, weeks, thisWeek: entries.filter((e) => e.key >= sunday && e.key <= today).length };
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
  const monday = shiftKey(today, -((keyDate(today).getUTCDay() + 6) % 7));
  const week = Array.from({ length: 7 }, (_, i) => shiftKey(today, i - 6));
  const perDay = new Map(days.map((d) => [d.key, d.entries.length]));
  return {
    days,
    count: entries.length,
    thisWeek: entries.filter((e) => e.key >= monday && e.key <= today).length,
    thisMonth: entries.filter((e) => e.key.slice(0, 7) === today.slice(0, 7)).length,
    month: MONTH_NAMES[keyDate(today).getUTCMonth()],
    last7: week.map((k) => perDay.get(k) ?? 0),
  };
}

/** When a done item finished: a task when it closed (else its last update), anything else its last activity. */
const doneAt = (i: { kind?: string; last_active_at: number; closed_at?: number | null }): number => (i.kind === "task" ? i.closed_at ?? i.last_active_at : i.last_active_at);

/** A priority page's completed items as a timeline: newest first under their local days, each on the day it finished (doneAt). Both apps. */
export function itemsTimeline<I extends { kind?: string; last_active_at: number; closed_at?: number | null }>(done: readonly I[], now: number = Date.now(), tz?: string): TimelineCounts & { count: number; days: Array<{ key: string; label: string; entries: Array<{ item: I }> }> } {
  const entries = [...done].sort((a, b) => doneAt(b) - doneAt(a)).map((item) => ({ item, key: dayKeyIn(doneAt(item), tz) }));
  return byDay(entries, now, tz);
}
