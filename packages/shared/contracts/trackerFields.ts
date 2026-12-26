// The fields a synced tracker has that a codecast task does not (docs/architecture/issue-sync.md S14).
//
// One description per tracker, read by both sides: the adapters (convex) say
// which fields they fill and the screens (web, phone) draw whatever the row
// holds from it, one renderer per type. A new tracker is its entry here and
// its adapter, never a screen.
//
// What codecast already syncs as its own (title, description, status,
// priority, assignee, labels) is not described again.
//
// A stored value carries its own `type`, and a reader draws it only when the
// key and the type are ones it knows and agree with this description. A newer
// server that adds a field or a type is therefore skipped by an older client,
// never drawn wrong.

import { clipWellFormed } from "./mcpServers";

export const TRACKER_FIELD_TYPES = ["text", "number", "date", "choice", "link"] as const;
export type TrackerFieldType = (typeof TRACKER_FIELD_TYPES)[number];

export type TrackerFieldSpec = {
  readonly key: string;
  /** The English name people see; the screen passes it through its translator. */
  readonly label: string;
  readonly type: TrackerFieldType;
  /** Nothing is editable yet; editing is a later change. */
  readonly editable: boolean;
};

/** One value as it is stored and sent: which of `text`, `number`, `date`, `url` is set follows `type`. */
export type TrackerFieldValue = {
  key: string;
  type: string;
  text?: string;
  number?: number;
  /** An ISO date ("2026-12-31") or timestamp. */
  date?: string;
  /** Where the tracker shows it; opened outside codecast. */
  url?: string;
};

/** Size limits: a tracker's text is untrusted, and the row is read by every teammate. */
export const TRACKER_FIELD_LIMITS = { fields: 16, text: 200, url: 500, date: 40 } as const;

const spec = (key: string, label: string, type: TrackerFieldType): TrackerFieldSpec => ({ key, label, type, editable: false });

export const GITHUB_FIELDS: readonly TrackerFieldSpec[] = [
  spec("milestone", "Milestone", "link"),
  spec("issue_type", "Issue type", "choice"),
];

export const LINEAR_FIELDS: readonly TrackerFieldSpec[] = [
  spec("cycle", "Cycle", "choice"),
  spec("estimate", "Estimate", "number"),
  spec("project", "Project", "link"),
  spec("project_milestone", "Milestone", "choice"),
  spec("due_date", "Due date", "date"),
];

export const KANEO_FIELDS: readonly TrackerFieldSpec[] = [
  spec("start_date", "Start date", "date"),
  spec("due_date", "Due date", "date"),
];

const SPECS: Record<string, readonly TrackerFieldSpec[]> = { github: GITHUB_FIELDS, linear: LINEAR_FIELDS, kaneo: KANEO_FIELDS };

/** A tracker's fields in display order; a tracker this build does not know has none. */
export const trackerFieldSpecs = (provider: string | undefined | null): readonly TrackerFieldSpec[] =>
  (provider && Object.prototype.hasOwnProperty.call(SPECS, provider) ? SPECS[provider] : undefined) ?? [];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Only a web address is ever linked: a tracker's `javascript:` or `data:` text is data, not a link. */
export function safeTrackerUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > TRACKER_FIELD_LIMITS.url) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Control characters (a name could recolor or retitle the terminal `cast task show` prints it to) and the marks that turn the text after them around. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** One line, capped. The cut never leaves half an emoji: Convex refuses such a string as an argument, and the source's whole read would stop on it. */
const cut = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\s+/g, " ").replace(UNPRINTABLE, "").trim();
  return text ? clipWellFormed(text, TRACKER_FIELD_LIMITS.text) : undefined;
};

/**
 * What a tracker's raw value becomes under `spec`, or null when it holds none
 * (empty, the wrong shape, an address that is not a web address). The one
 * place a value is shaped and capped, whichever tracker it came from.
 */
export function trackerFieldValue(
  spec: TrackerFieldSpec,
  raw: { text?: unknown; number?: unknown; date?: unknown; url?: unknown },
): TrackerFieldValue | null {
  const base = { key: spec.key, type: spec.type };
  switch (spec.type) {
    case "text":
    case "choice": {
      const text = cut(raw.text);
      return text ? { ...base, text } : null;
    }
    case "link": {
      const text = cut(raw.text);
      if (!text) return null;
      const url = safeTrackerUrl(raw.url);
      return url ? { ...base, text, url } : { ...base, text };
    }
    case "number":
      return typeof raw.number === "number" && Number.isFinite(raw.number) ? { ...base, number: raw.number } : null;
    case "date": {
      const date = typeof raw.date === "string" ? raw.date.trim() : "";
      return date.length <= TRACKER_FIELD_LIMITS.date && ISO_DATE.test(date) && Number.isFinite(Date.parse(date)) ? { ...base, date } : null;
    }
    default:
      return null;
  }
}

/** One value a screen draws: its description and what the row holds. */
export type ShownTrackerField = { spec: TrackerFieldSpec; value: TrackerFieldValue };

/**
 * The fields to draw for a task of `provider`, in the description's order.
 * A stored value is skipped when the description has no such key, when its type
 * is not one this build draws, when it disagrees with the description's, or when
 * it holds nothing of that type. Never throws on a row from a newer server.
 */
export function shownTrackerFields(provider: string | undefined | null, stored: readonly TrackerFieldValue[] | null | undefined): ShownTrackerField[] {
  if (!stored?.length) return [];
  const byKey = new Map<string, TrackerFieldValue>();
  for (const value of stored) if (value && typeof value.key === "string") byKey.set(value.key, value);
  const out: ShownTrackerField[] = [];
  for (const spec of trackerFieldSpecs(provider)) {
    const value = byKey.get(spec.key);
    if (!value || value.type !== spec.type || !(TRACKER_FIELD_TYPES as readonly string[]).includes(value.type)) continue;
    const clean = trackerFieldValue(spec, value);
    if (clean) out.push({ spec, value: clean });
  }
  return out;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A date as a person reads it. A plain date ("2026-12-31", Linear's due date) is a calendar day with no
 * zone, so it is written as that day wherever the reader is. A timestamp (Kaneo's due date) is an instant, so
 * it is written as the day it is for the reader. Unreadable text comes back as it is.
 */
export function trackerDateText(date: string, locale?: string): string {
  const at = Date.parse(date);
  if (!Number.isFinite(at)) return date;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", ...(DATE_ONLY.test(date) ? { timeZone: "UTC" } : {}) }).format(at);
  } catch {
    return date;
  }
}

/** A number as a person reads it: whole when it is whole, else as many decimals as it has (Linear's estimates are points). */
export const trackerNumberText = (n: number, locale?: string): string => {
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n);
  } catch {
    return String(n);
  }
};
