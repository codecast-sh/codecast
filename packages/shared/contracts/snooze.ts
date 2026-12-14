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
