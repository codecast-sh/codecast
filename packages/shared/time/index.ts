// Timestamp formatting shared by web, mobile and the CLI. One set of
// thresholds for every relative stamp, and one rule for when a stamp stops
// being relative and becomes a calendar date, so the same doc reads the same
// age on every surface.
//
// Keeps zero static imports of ../i18n so CLI entry points that import this
// module stay off the i18n module graph; ../i18n/activeLocale pushes updates
// here via setTimeLocale().

export type TimeLocale = "en" | "zh-CN";

let activeTimeLocale: TimeLocale = "en";

export function getTimeLocale(): TimeLocale {
  return activeTimeLocale;
}

export function setTimeLocale(locale: TimeLocale): void {
  activeTimeLocale = locale;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Relative stamps become calendar dates past this age. */
export const RELATIVE_WINDOW_MS = 7 * DAY;

/** This runtime's IANA zone, so a typed "2026-10-14 09:00" means 09:00 where
 *  the person is, not in UTC. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Whether the runtime knows `timeZone` as an IANA zone. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Short English day and month names, spelled out rather than asked of Intl,
 *  which an engine may print its own way. */
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// One formatter per option set. Each toLocaleDateString(locale, options) and
// each new Intl.DateTimeFormat builds a formatter, and these run for every
// stamp a transcript or list draws. Keyed by the process zone too: a test (or
// a server) may change TZ while running, and a formatter keeps the zone it was
// built in; a browser cannot change its zone mid-session.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(key: string, options: Intl.DateTimeFormatOptions, intlLocale = "en-US"): Intl.DateTimeFormat {
  const k = `${(globalThis as { process?: { env?: { TZ?: string } } }).process?.env?.TZ ?? ""}\u0000${intlLocale}\u0000${key}`;
  let f = formatters.get(k);
  if (!f) formatters.set(k, (f = new Intl.DateTimeFormat(intlLocale, options)));
  return f;
}

function intlLocaleFor(locale: TimeLocale): string {
  return locale === "zh-CN" ? "zh-CN" : "en-US";
}

/** The wall clock `ts` reads in `timeZone` (month 1-12). Without a zone it is
 *  Date's own local getters, so the phone's path (Hermes) leans on no Intl
 *  option an engine may print its own way. */
export function wallClock(ts: number, timeZone: string | undefined) {
  if (!timeZone) {
    const d = new Date(ts);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }
  const p = Object.fromEntries(
    formatterFor(`wall:${timeZone}`, { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
      .formatToParts(ts)
      .map((x) => [x.type, Number(x.value)]),
  );
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second };
}

/** The instant the wall time `wall` (its fields read as UTC) names in
 *  `timeZone`. The zone's offset is taken twice, the second time at the
 *  first answer, so a time across a daylight saving change lands right. */
export function wallTimeIn(wall: number, timeZone: string | undefined): number {
  const offset = (ts: number) => {
    const p = wallClock(ts, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ts - (ts % 1000));
  };
  return wall - offset(wall - offset(wall));
}

// A target day (an initiative's `target_date`) is a calendar day, not a
// moment: "2026-12-31" must read back as the same day in every timezone. It
// is stored as the last instant of that day in UTC and read back as the UTC
// day, so the CLI and the web picker agree on the day and neither opens a day
// late west of UTC. Every writer and reader goes through this pair.
const TARGET_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "YYYY-MM-DD" → the stamp to store, or null for a malformed or rolled day (Feb 30). */
export function targetDayStamp(day: string): number | null {
  const m = TARGET_DAY.exec(day.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ts = Date.UTC(y, mo - 1, d, 23, 59, 59, 999);
  const back = new Date(ts);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? ts : null;
}

/** A stored target stamp → "YYYY-MM-DD"; undefined when there is none. */
export function targetDayOf(ts?: number | null): string | undefined {
  return ts ? new Date(ts).toISOString().slice(0, 10) : undefined;
}

/** A stored target stamp → "Oct 30", with the year when it is not this one:
 *  the stored day in every timezone, where formatShortDate would name the
 *  viewer's local day of the stamp's instant. */
export function formatTargetDay(ts: number, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  const [y, m, d] = targetDayOf(ts)!.split("-").map(Number);
  return formatShortDate(new Date(y, m - 1, d, 12).getTime(), now, locale);
}

/** Whether a stored target day is over where the viewer is: their own
 *  calendar reads a later day. A day due today is late only tomorrow. */
export function targetDayPassed(ts: number, now: number = Date.now()): boolean {
  const d = new Date(now);
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return targetDayOf(ts)! < today;
}

export function relTimeShortFor(ms: number, now: number, locale: TimeLocale): string {
  const diff = now - ms;
  if (locale === "zh-CN") {
    if (diff < MINUTE) return "刚刚";
    if (diff < HOUR) return `${Math.floor(diff / MINUTE)}分钟`;
    if (diff < DAY) return `${Math.floor(diff / HOUR)}小时`;
    return `${Math.floor(diff / DAY)}天`;
  }
  if (diff < MINUTE) return "now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  return `${Math.floor(diff / DAY)}d`;
}

// Compact relative age, e.g. "now", "3m", "2h", "5d" (no "ago" suffix — meant
// for tight badges/chips). For full "3m ago" phrasing use formatRelative.
// Pass `now` when the caller already holds a shared clock (useCoarseNow), so
// every stamp on a surface ages off the same tick.
export function relTimeShort(ms: number, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  return relTimeShortFor(ms, now, locale);
}

/** "just now" / "12m ago" / "3h ago" / "2d ago" — relTimeShort with the
 *  suffix; one set of thresholds for every relative stamp. */
export function formatRelative(ts: number, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  const short = relTimeShortFor(ts, now, locale);
  if (locale === "zh-CN") return short === "刚刚" ? "刚刚" : `${short}前`;
  return short === "now" ? "just now" : `${short} ago`;
}

/** "Aug 2" — the short calendar form for a date that is past the relative
 *  range; the year is added only when it is not the current one. */
export function formatShortDate(ts: number, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const intl = intlLocaleFor(locale);
  return (sameYear
    ? formatterFor("short", { month: "short", day: "numeric" }, intl)
    : formatterFor("shortYear", { month: "short", day: "numeric", year: "numeric" }, intl)).format(d);
}

export function formatDateFullFor(ts: number, locale: TimeLocale): string {
  return formatterFor("full", {
    weekday: "long", month: "long", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  }, intlLocaleFor(locale)).format(ts);
}

/** The long form a relative stamp's tooltip shows. */
export function formatDateFull(ts: number, locale: TimeLocale = getTimeLocale()): string {
  return formatDateFullFor(ts, locale);
}

/** The one rule for a human-facing stamp: relative while it is recent
 *  ("3h ago"), a calendar date once it is older than a week ("Aug 2",
 *  "Aug 2, 2025"). */
export function formatDateSmart(ts: number, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  return now - ts < RELATIVE_WINDOW_MS ? formatRelative(ts, now, locale) : formatShortDate(ts, now, locale);
}

export type DatedRow = { created_at: number; updated_at?: number | null };

// A row's first write also stamps updated_at, and a follow-up write in the
// same minute (the title heading rewrite, a sync echo) is still "creation" to
// a reader. Only a later edit counts as an update.
const EDIT_GRACE_MS = MINUTE;

/** Was the row edited after it was created? */
export function wasEdited(row: DatedRow): boolean {
  const updated = row.updated_at ?? row.created_at;
  return updated - row.created_at > EDIT_GRACE_MS;
}

/** The short label for a row's dates: "Created 3h ago", or when it was edited
 *  later, "Created Aug 2 · Updated 3h ago". */
export function describeDates(row: DatedRow, now: number = Date.now(), locale: TimeLocale = getTimeLocale()): string {
  const createdPrefix = locale === "zh-CN" ? "创建于 " : "Created ";
  const updatedPrefix = locale === "zh-CN" ? "更新于 " : "Updated ";
  const created = `${createdPrefix}${formatDateSmart(row.created_at, now, locale)}`;
  if (!wasEdited(row)) return created;
  return `${created} · ${updatedPrefix}${formatDateSmart(row.updated_at!, now, locale)}`;
}

/** The long form for a tooltip: one full date per line. */
export function describeDatesFull(row: DatedRow, locale: TimeLocale = getTimeLocale()): string {
  const createdPrefix = locale === "zh-CN" ? "创建于 " : "Created ";
  const updatedPrefix = locale === "zh-CN" ? "更新于 " : "Updated ";
  const created = `${createdPrefix}${formatDateFull(row.created_at, locale)}`;
  if (!wasEdited(row)) return created;
  return `${created}\n${updatedPrefix}${formatDateFull(row.updated_at!, locale)}`;
}

// A time a person types on a filter: "today", "yesterday", "7d", "2w ago",
// "24h", or anything Date.parse reads ("2026-09-01"). One reader for the CLI's
// -s/-e flags and the after:/before: operators of a session query, so both
// spellings of a window mean the same instant. null when it cannot be read.
export function parseRelativeDate(input: string, now: number = Date.now()): number | null {
  const lowered = input.toLowerCase().trim();

  if (lowered === "today") return new Date(now).setHours(0, 0, 0, 0);
  if (lowered === "yesterday") return now - DAY;

  const relMatch = lowered.match(/^(\d+)\s*(d|day|days|h|hour|hours|w|week|weeks)(\s*ago)?$/);
  if (relMatch) {
    const num = parseInt(relMatch[1]);
    const unit = relMatch[2][0];
    return now - num * (unit === "d" ? DAY : unit === "h" ? HOUR : 7 * DAY);
  }

  const parsed = Date.parse(input);
  return isNaN(parsed) ? null : parsed;
}

// End bounds read a date-only input as the END of that day, so a start and end
// of 2026-06-05 mean the whole day instead of an empty window (a bare date
// otherwise parses to the midnight that starts it).
export function parseEndDate(input: string, now: number = Date.now()): number | null {
  const parsed = parseRelativeDate(input, now);
  if (parsed === null) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(input.trim())) return parsed + DAY - 1;
  return parsed;
}

// "24h", "90m", "1.5h", "2d", "1w", "30s", "500ms" → milliseconds; the long
// unit spellings ("30min", "2hours", "1day", "2weeks") read the same, and parts
// add up ("4h40m", "1d 12h", "2h30m"). The one duration grammar for a length of
// time a person or a manifest writes: `cast trigger --in/--every`, `cast stack
// --policy`, `cast connector grant --until`, an app connector watch's `every`.
// Throws with a message that names the input.
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)(?![a-z])\s*/giy;

export function parseDuration(raw: string): number {
  const text = raw.trim();
  let total = 0;
  let at = 0;
  DURATION_PART.lastIndex = 0;
  for (let m = DURATION_PART.exec(text); m; m = DURATION_PART.exec(text)) {
    const unit = m[2].toLowerCase();
    const ms = unit === "ms" ? 1 : unit[0] === "s" ? 1000 : unit[0] === "m" ? MINUTE : unit[0] === "h" ? HOUR : unit[0] === "w" ? 7 * DAY : DAY;
    total += parseFloat(m[1]) * ms;
    at = DURATION_PART.lastIndex;
  }
  if (!text || at !== text.length) throw new Error(`"${raw}" is not a duration (use 30m, 2h30m, 1d, 1w)`);
  const out = Math.round(total);
  if (out <= 0) throw new Error("A duration must be positive");
  return out;
}

// A moment a person names for a run: "06:00", "6:30pm", "9am", each optionally
// followed by a zone ("06:00 UTC", "09:00 America/New_York"), meaning the next
// time the clock reads that; or an ISO date and time ("2026-10-17T06:00:00Z",
// "2026-10-17 06:00", "2026-10-17T06:00 Europe/Paris"). A time without a zone
// or offset is read in `timeZone`, else this runtime's zone. Null when the
// text is neither, or names a zone the runtime does not know.
const CLOCK_TIME = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i;
const ISO_MOMENT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

export function parseClockTime(raw: string, now: number = Date.now(), timeZone?: string): number | null {
  let text = raw.trim();
  let zone = timeZone;
  const lastSpace = text.lastIndexOf(" ");
  const tail = lastSpace > 0 ? text.slice(lastSpace + 1) : "";
  if (tail && /^[A-Za-z]/.test(tail) && !/^(am|pm)$/i.test(tail)) {
    const named = /^(utc|gmt|z)$/i.test(tail) ? "UTC" : tail;
    if (!isKnownTimeZone(named)) return null;
    zone = named;
    text = text.slice(0, lastSpace).trim();
  }
  const clock = CLOCK_TIME.exec(text);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const meridiem = clock[3]?.toLowerCase();
    if (!clock[2] && !meridiem) return null;
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
    }
    if (hour > 23 || minute > 59) return null;
    const today = wallClock(now, zone);
    for (let day = 0; day < 3; day++) {
      const at = wallTimeIn(Date.UTC(today.year, today.month - 1, today.day + day, hour, minute), zone);
      if (at > now) return at;
    }
    return null;
  }
  const iso = ISO_MOMENT.exec(text);
  if (!iso || iso[4] === undefined) return null;
  const [y, mo, d, h, mi, sec] = iso.slice(1, 7).map((x) => Number(x ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, sec);
  const back = new Date(wall);
  if (back.getUTCDate() !== d || back.getUTCMonth() !== mo - 1 || back.getUTCHours() !== h || back.getUTCMinutes() !== mi) return null;
  const offset = iso[7];
  if (!offset) return wallTimeIn(wall, zone);
  if (offset.toUpperCase() === "Z") return wall;
  const digits = offset.replace(":", "");
  const minutes = Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5));
  return wall - (digits[0] === "-" ? -1 : 1) * minutes * MINUTE;
}

/** The inverse of parseDuration for whole units: 86_400_000 → "1d". */
export function formatDuration(ms: number): string {
  if (ms % DAY === 0) return `${ms / DAY}d`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  if (ms % MINUTE === 0) return `${ms / MINUTE}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** The time of day where the reader is. */
function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** When something happens next, said the way a person would: "today at 8:00
 *  AM", "tomorrow at 9:30 AM", "Thursday at 7:00 PM", "Oct 21 at 8:00 AM". */
export function whenSaid(at: number, now: number): string {
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  if (days === 0) return `today at ${clock(at)}`;
  if (days === 1) return `tomorrow at ${clock(at)}`;
  if (days === -1) return `yesterday at ${clock(at)}`;
  if (days > 1 && days < 7) return `${new Date(at).toLocaleDateString([], { weekday: "long" })} at ${clock(at)}`;
  return `${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })} at ${clock(at)}`;
}
