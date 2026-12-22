// Temporary sessions as the screens draw them (convex/sessionDelete.ts holds the rules, lib/temporarySessions.ts the sweep).
// One row per session in the store's `temporarySessions` collection, fed by sessionDelete.listTemporary: `active` while its idle
// clock runs, `expired` inside the day after it (hidden everywhere else, listed in "Recently expired"), `permanent` while the
// one-line notice of a session that turned ordinary by itself waits to be dismissed. A session with no row is an ordinary one.
// Nothing here is stored twice: the expiry time of an active session is its last activity plus the person's idle limit.
import type { TranslateFn } from "../i18n/translate";

export type TemporaryPhase = "active" | "expired" | "permanent";

export type TemporaryRow = {
  _id: string;
  conversation_id: string;
  phase: TemporaryPhase;
  created_at: number;
  expired_at?: number;
  delete_at?: number;
  permanent_reason?: string;
  title?: string | null;
  agent_type?: string;
  message_count?: number;
};

export const DEFAULT_TEMPORARY_IDLE_MS = 60 * 60_000;
/** The idle limits a person picks from (the server accepts a minute to 30 days). */
export const TEMPORARY_IDLE_CHOICES: readonly number[] = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000, 7 * 24 * 60 * 60_000];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** When an active session expires: its last activity plus the idle limit. */
export function temporaryExpiresAt(lastActiveAt: number | undefined, createdAt: number, idleMs: number): number {
  return Math.max(lastActiveAt ?? 0, createdAt) + idleMs;
}

/** A span as one short phrase ("12 minutes", "3 hours", "1 day"), rounded up so a countdown never reads zero before it ends. */
export function spanLabel(t: TranslateFn, ms: number): string {
  const left = Math.max(ms, 0);
  if (left >= DAY) return t("{count, plural, one {# day} other {# days}}", { count: Math.ceil(left / DAY) });
  if (left >= HOUR) return t("{count, plural, one {# hour} other {# hours}}", { count: Math.ceil(left / HOUR) });
  return t("{count, plural, one {# minute} other {# minutes}}", { count: Math.max(1, Math.ceil(left / MINUTE)) });
}

/** The marker's state line for a session still counting down, or inside its day after expiry. Null for a row with no clock (a notice). */
export function temporaryStateLine(t: TranslateFn, row: Pick<TemporaryRow, "phase" | "delete_at">, expiresAt: number, now: number): string | null {
  if (row.phase === "active") return t("Expires in {span}", { span: spanLabel(t, expiresAt - now) });
  if (row.phase === "expired") return t("Deleted in {span}", { span: spanLabel(t, (row.delete_at ?? now) - now) });
  return null;
}

/** The one-line notice of a session that turned ordinary on its own. */
export function permanentNotice(t: TranslateFn, reason: string | undefined): string {
  switch (reason) {
    case "subagent": return t("Kept: it started a subagent, so it no longer expires.");
    case "child_session": return t("Kept: it started another session, so it no longer expires.");
    case "fork": return t("Kept: it was forked, so it no longer expires.");
    case "task": return t("Kept: it created a task, so it no longer expires.");
    case "plan": return t("Kept: it created a plan, so it no longer expires.");
    case "doc": return t("Kept: it wrote a doc, so it no longer expires.");
    case "decision": return t("Kept: it created a decision, so it no longer expires.");
    case "page": return t("Kept: it published a page, so it no longer expires.");
    case "share": return t("Kept: it was shared, so it no longer expires.");
    case "commit": return t("Kept: it made a commit, so it no longer expires.");
    default: return t("Kept: something outside it now points at it, so it no longer expires.");
  }
}
