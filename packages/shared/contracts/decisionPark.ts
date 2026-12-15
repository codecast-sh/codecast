// Parking a decision: a person sets an open decision aside on their own queue
// row with an optional note on what it waits for, until a time (the snooze's
// snoozed_until) or until a task, plan or another decision finishes. One model
// with snooze: a time-only park is a snooze with no note. Web, phone, server
// and CLI read refs and words through here.
//
// Imported by path (@codecast/shared/contracts/decisionPark).
import { isTerminalTaskStatus } from "../tasks/statuses";
import { CLOSED_PLAN_STATUSES } from "./openPlans";

export const PARK_ON_KINDS = ["task", "plan", "decision"] as const;
export type ParkOnKind = (typeof PARK_ON_KINDS)[number];

/** What a parked decision waits on: the thing's Convex id (the wake keys on it, since short ids collide across
 *  workspaces), its short id and title for display. */
export type ParkedOn = { kind: ParkOnKind; id: string; ref: string; title?: string };

/** A park as a client asks for it: a note, and the short id of the thing to wait on. */
export type ParkRequest = { note?: string; on?: string };

/** The longest note kept: a line on what it waits for, never a document. */
export const PARK_NOTE_MAX = 200;

export function cleanParkNote(note: string | null | undefined): string | undefined {
  const text = (note ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, PARK_NOTE_MAX) : undefined;
}

/** A task (ct-12), plan (pl-3) or decision (sd-40), canonical; or why not. */
export function parseParkRef(raw: string): { ok: true; kind: ParkOnKind; ref: string } | { ok: false; error: string } {
  const m = /^(ct|pl|sd)-0*(\d+)$/i.exec((raw ?? "").trim());
  if (!m || !Number(m[2])) return { ok: false, error: `"${(raw ?? "").trim()}" is not a task (ct-12), plan (pl-3) or decision (sd-40)` };
  const prefix = m[1].toLowerCase();
  const kind: ParkOnKind = prefix === "ct" ? "task" : prefix === "pl" ? "plan" : "decision";
  return { ok: true, kind, ref: `${prefix}-${Number(m[2])}` };
}

/** Whether a task, plan or decision with this status has finished, so a decision parked on it comes back. */
export function parkTargetFinished(kind: ParkOnKind, status: string | null | undefined): boolean {
  const s = status ?? "";
  if (kind === "task") return isTerminalTaskStatus(s);
  if (kind === "plan") return CLOSED_PLAN_STATUSES.has(s);
  return s !== "" && s !== "pending" && s !== "checking";
}

/** A person's park on their queue row: out of their queue until the time, or until the thing finishes, and the note on
 *  what it waits for, kept after it comes back. */
export type ParkFields = { snoozed_until?: number | null; parked_on?: ParkedOn | null; park_note?: string | null };

/** A client row with its viewer's park lifted (a pass or a move hands it to a queue row that holds none); the note stays. */
export const UNPARKED = { snoozed_until: null, parked_on: null } as const satisfies ParkFields;

/** Whether the row is parked now: until a time not yet come, or on a thing not yet finished. */
export function parkedNow(row: ParkFields, now: number = Date.now()): boolean {
  return (row.snoozed_until ?? 0) > now || !!row.parked_on;
}

/** Whether a client's decision row says its viewer parked it: the server sends the time and thing only while parked. */
export function isParkedDecision(d: { snoozed_until?: number | null; parked_on?: ParkedOn | null }): boolean {
  return !!d.snoozed_until || !!d.parked_on;
}
