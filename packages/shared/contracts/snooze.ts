// Snooze's one set of choices, for everything that snoozes: a session, a priority, a decision. Each is a span from
// now that keeps the local time of day; the key is the palette's shortcut.
export const SNOOZE_CHOICES = [
  { key: "1", label: "1 day", days: 1 },
  { key: "3", label: "3 days", days: 3 },
  { key: "w", label: "1 week", days: 7 },
  { key: "m", label: "1 month", days: 0 },
] as const;

export type SnoozeKey = (typeof SNOOZE_CHOICES)[number]["key"];

export function snoozeUntil(key: SnoozeKey, now = Date.now()): number {
  const choice = SNOOZE_CHOICES.find((item) => item.key === key);
  if (!choice) throw new Error("Invalid snooze duration");
  const date = new Date(now);
  if (choice.days) date.setDate(date.getDate() + choice.days);
  else {
    const day = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + 1);
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    date.setDate(Math.min(day, lastDay));
  }
  return date.getTime();
}

/** Every choice with its wake time from `now`, as a menu lists them. */
export function snoozeChoices(now = Date.now()): Array<{ key: SnoozeKey; label: string; until: number }> {
  return SNOOZE_CHOICES.map((c) => ({ key: c.key, label: c.label, until: snoozeUntil(c.key, now) }));
}

/** The hour a picked day wakes at when no time is given: the start of the working morning. */
export const SNOOZE_DEFAULT_HOUR = 9;

/**
 * A picked day ("YYYY-MM-DD") and optional time ("HH:MM") as a local wake
 * time; a day alone wakes at SNOOZE_DEFAULT_HOUR. Null when either is
 * malformed or names a day the calendar lacks (Feb 30).
 */
export function snoozeAt(date: string, time?: string | null): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!d) return null;
  const t = time?.trim() ? /^(\d{1,2}):(\d{2})$/.exec(time.trim()) : null;
  if (time?.trim() && !t) return null;
  const [y, m, day] = [Number(d[1]), Number(d[2]) - 1, Number(d[3])];
  const [h, min] = t ? [Number(t[1]), Number(t[2])] : [SNOOZE_DEFAULT_HOUR, 0];
  if (h > 23 || min > 59) return null;
  const at = new Date(y, m, day, h, min);
  return at.getFullYear() === y && at.getMonth() === m && at.getDate() === day ? at.getTime() : null;
}

/** A local day as snoozeAt reads it ("YYYY-MM-DD"). */
export function snoozeDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A picked wake time as its button says it: "Mon, Dec 15, 9 AM" (the year only when it is not now's). */
export function snoozeAtLabel(at: number, now = Date.now()): string {
  const d = new Date(at);
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", ...(d.getMinutes() ? { minute: "2-digit" } : {}) });
  return `${day}, ${time}`;
}
