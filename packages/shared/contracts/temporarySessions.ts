// Temporary sessions as the screens draw them (convex/sessionDelete.ts holds the rules, lib/temporarySessions.ts the sweep).
// One row per session in the store's `temporarySessions` collection, fed by sessionDelete.listTemporary: `active` while its idle
// clock runs, `expired` inside the day after it (hidden everywhere else, listed in "Recently expired"), `permanent` while the
// one-line notice of a session that turned ordinary by itself waits to be dismissed. A session with no row is an ordinary one.
// Nothing here is stored twice: the expiry time of an active session is its last activity plus the person's idle limit.
import type { TranslateFn } from "../i18n/translate";

/** `kept` is a session the person kept: it has no countdown and no notice, and holds only the revision of the row, which a Make temporary
 *  names (convex lib/temporaryPress). It is a value the window holds, never a state a screen draws. */
export type TemporaryPhase = "active" | "expired" | "permanent" | "kept";

/** What a Keep answers: the revision it left the row at, and for a Keep that changed nothing (`ignored`: a replay, or a press its own
 *  window passed since) the row it found, as the feed draws it, so the window that pressed it can show that row at once. */
export type KeepAnswer = { phase: string; rev?: number; ignored?: true; created_at?: number; expired_at?: number; delete_at?: number; permanent_reason?: string };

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
  /** The row's revision: raised by every applied press and every revival, the value a press names (convex lib/temporaryPress). */
  rev?: number;
};

/** The revision of a row a press names: the larger of the row's own and the one an answer of the server carried (a row the feed
 *  does not hold, such as the 301st kept session, is still named by its answer). Null: the window knows no row. */
export function heldRev(row: { rev?: number } | null | undefined, learned: number | undefined): number | null {
  const held = [row?.rev, learned].filter((n): n is number => typeof n === "number");
  return held.length ? Math.max(...held) : null;
}

export const DEFAULT_TEMPORARY_IDLE_MS = 60 * 60_000;
/** The idle limits a person picks from (the server accepts a minute to 30 days). */
export const TEMPORARY_IDLE_CHOICES: readonly number[] = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000, 7 * 24 * 60 * 60_000];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GRACE_MS = DAY;

/** When an active session expires: its last activity plus the idle limit. */
export function temporaryExpiresAt(lastActiveAt: number | undefined, createdAt: number, idleMs: number): number {
  return Math.max(lastActiveAt ?? 0, createdAt) + idleMs;
}

/** What a shorter idle limit does to the sessions running now. The limit is one setting, read live (a session's expiry is its last
 *  activity plus it), so lowering it moves every running countdown at once. This counts the active sessions that would run out within
 *  `withinMs` under the new limit (a running countdown pulled nearer, or one already past it that goes at once), and names the nearest. A limit that is not shorter moves no
 *  countdown nearer, so it counts nothing. */
export function sessionsExpiringSooner(
  rows: ReadonlyArray<{ phase: string; created_at: number; lastActive?: number }>,
  currentMs: number,
  nextMs: number,
  now: number,
  withinMs: number = HOUR,
): { count: number; soonest: number | null } {
  if (nextMs >= currentMs) return { count: 0, soonest: null };
  let count = 0;
  let soonest: number | null = null;
  for (const r of rows) {
    if (r.phase !== "active") continue;
    const before = temporaryExpiresAt(r.lastActive, r.created_at, currentMs);
    const after = temporaryExpiresAt(r.lastActive, r.created_at, nextMs);
    if (after >= before || after > now + withinMs) continue;
    count++;
    soonest = soonest === null ? after : Math.min(soonest, after);
  }
  return { count, soonest };
}

/** What a countdown says before it is worded: whole days and hours from an hour up, whole minutes under it, and "under" for the last
 *  minute. Every unit rounds down, so a countdown never reads more time than is left (a clock a minute behind, or one that ticks every
 *  half minute, only ever makes it read short). */
function spanParts(ms: number): { unit: "day" | "hour" | "minute" | "under"; count: number } {
  const left = Math.max(ms, 0);
  if (left >= DAY) return { unit: "day", count: Math.floor(left / DAY) };
  if (left >= HOUR) return { unit: "hour", count: Math.floor(left / HOUR) };
  if (left >= MINUTE) return { unit: "minute", count: Math.floor(left / MINUTE) };
  return { unit: "under", count: 0 };
}

/** A countdown as one short phrase ("12 minutes", "3 hours", "1 day", "less than a minute"), rounded down. */
export function spanLabel(t: TranslateFn, ms: number): string {
  const { unit, count } = spanParts(ms);
  if (unit === "day") return t("{count, plural, one {# day} other {# days}}", { count });
  if (unit === "hour") return t("{count, plural, one {# hour} other {# hours}}", { count });
  if (unit === "minute") return t("{count, plural, one {# minute} other {# minutes}}", { count });
  return t("less than a minute");
}

/** The same countdown for a chip that must not be cut off ("14 min", "3 hr", "1 d", "<1 min"). */
export function shortSpanLabel(t: TranslateFn, ms: number): string {
  const { unit, count } = spanParts(ms);
  if (unit === "day") return t("{count} d", { count });
  if (unit === "hour") return t("{count} hr", { count });
  if (unit === "minute") return t("{count} min", { count });
  return t("<1 min");
}

/** A limit as the person set it ("15 minutes", "4 hours", "7 days"): exact, where a countdown rounds. */
export function limitLabel(t: TranslateFn, ms: number): string {
  if (ms >= DAY && ms % DAY === 0) return t("{count, plural, one {# day} other {# days}}", { count: ms / DAY });
  if (ms >= HOUR && ms % HOUR === 0) return t("{count, plural, one {# hour} other {# hours}}", { count: ms / HOUR });
  return t("{count, plural, one {# minute} other {# minutes}}", { count: Math.max(1, Math.round(ms / MINUTE)) });
}

/** The time left of an active session: its expiry, never more than the idle limit (a clock behind its activity cannot add to it). */
export function expiresInMs(expiresAt: number, now: number, idleMs: number): number {
  return Math.min(expiresAt - now, idleMs);
}

/** The time left of the day after expiry, never more than that day. */
export function deletedInMs(deleteAt: number | undefined, now: number): number {
  return Math.min((deleteAt ?? now) - now, GRACE_MS);
}

/** "Deleted in 3 hours": the day of grace after an expiry. */
export function graceLine(t: TranslateFn, deleteAt: number | undefined, now: number): string {
  return t("Deleted in {span}", { span: spanLabel(t, deletedInMs(deleteAt, now)) });
}

/** The marker's state line for a session still counting down, or inside its day after expiry. Null for a row with no clock (a notice).
 *  A countdown also says what the expiry does: the session is hidden at that time and its rows are deleted a day later (GRACE_MS). */
export function temporaryStateLine(t: TranslateFn, row: Pick<TemporaryRow, "phase" | "delete_at">, expiresAt: number, now: number, idleMs: number = DEFAULT_TEMPORARY_IDLE_MS): string | null {
  if (row.phase === "active") return t("Expires in {span}, deleted a day later", { span: spanLabel(t, expiresInMs(expiresAt, now, idleMs)) });
  if (row.phase === "expired") return graceLine(t, row.delete_at, now);
  return null;
}

/** The marker chip's line, short enough to never be cut off: "14 min left" while it counts down, "Deleted in 23 hr" inside the day after
 *  it expired (the full sentence, `temporaryStateLine`, heads the sheet and the tooltip). Null for a row with no clock (a notice). */
export function temporaryChipLine(t: TranslateFn, row: Pick<TemporaryRow, "phase" | "delete_at">, expiresAt: number, now: number, idleMs: number = DEFAULT_TEMPORARY_IDLE_MS): string | null {
  if (row.phase === "active") return t("{span} left", { span: shortSpanLabel(t, expiresInMs(expiresAt, now, idleMs)) });
  if (row.phase === "expired") return t("Deleted in {span}", { span: shortSpanLabel(t, deletedInMs(row.delete_at, now)) });
  return null;
}

/** What the switch and the menu row that make a session temporary say, from the person's own idle limit: "Delete after 1 hour idle".
 *  Before the limit has loaded it names no number, so it never says an hour about a person whose limit is a day. */
export function temporaryDeleteWords(t: TranslateFn, idleMs: number | null | undefined): string {
  if (typeof idleMs !== "number" || !(idleMs > 0)) return t("Delete after sitting idle");
  return t("Delete after {limit} idle", { limit: limitLabel(t, idleMs) });
}

/** The composer's resting words in a session that expired and is not yet deleted: a message sent there brings it back (the server
 *  revives an expired session on a newer message, with a fresh idle clock), and it is still temporary. Null for any other state. */
export function temporaryComposerWords(t: TranslateFn, phase: TemporaryPhase | undefined): string | null {
  return phase === "expired" ? t("Sending brings it back, still temporary") : null;
}

/** Whether the owner is told that a session the server will not hand over expired: its own temporary list holds an expired row, and the
 *  lookup that came back empty did answer. A lookup that failed (the server never answered) knows nothing about the row, so nothing is
 *  claimed. Someone who is not the owner has no row, so they are never told. One rule for the web page and the phone's screen. */
export function ownerIsToldExpired(phase: TemporaryPhase | undefined, lookupFailed?: boolean): boolean {
  return phase === "expired" && !lookupFailed;
}

/** Whether a session can be made temporary as far as its own row says: the team cannot read it. The server refuses a shared one
 *  (a team's, or one carrying a share trace), and a session shared by a link only shows there, so a link share is not checked here. */
export function isPrivateForTemporary(row: { is_private?: boolean | null; team_visibility?: string | null; team_id?: unknown } | null | undefined): boolean {
  if (!row) return false;
  if (row.team_visibility && row.team_visibility !== "private") return false;
  return !(row.is_private === false && row.team_id);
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
    case "kept": return t("Kept: you chose to keep it, so it no longer expires.");
    default: return t("Kept: something outside it now points at it, so it no longer expires.");
  }
}

/** What kept a session, as a phrase for the refusal "Something already points at this session ({what})". */
function reasonPhrase(t: TranslateFn, reason: string): string {
  switch (reason) {
    case "subagent": return t("a subagent");
    case "child_session": return t("another session");
    case "fork": return t("a fork");
    case "task": return t("a task");
    case "plan": return t("a plan");
    case "doc": return t("a doc");
    case "decision": return t("a decision");
    case "page": return t("a published page");
    case "share": return t("a share");
    case "commit": return t("a commit");
    default: return t("something outside it");
  }
}

/** A refusal of the server (convex/lib/temporarySessions.ts, sessionDelete.ts) in the person's language, from its English sentence.
 *  A sentence it does not know comes back as it was. */
export function temporaryRefusalText(t: TranslateFn, message: string): string {
  const points = message.match(/^Something already points at this session \((.+)\), so it cannot be temporary$/);
  if (points) return t("Something already points at this session ({what}), so it cannot be temporary", { what: reasonPhrase(t, points[1]) });
  switch (message) {
    case "Only the session's owner can make it temporary": return t("Only the session's owner can make it temporary");
    case "Only a session of its own can be temporary": return t("Only a session of its own can be temporary");
    case "A priority's own session cannot be temporary": return t("A priority's own session cannot be temporary");
    case "Only a private session can be temporary: this one is shared or someone else can reach it": return t("Only a private session can be temporary: this one is shared or someone else can reach it");
    case "Only the session's owner can keep it": return t("Only the session's owner can keep it");
    case "Only the session's owner can delete it": return t("Only the session's owner can delete it");
    case "This session is already being deleted": return t("This session is already being deleted");
    case "Not a temporary session of yours": return t("Not a temporary session of yours");
    case "Conversation not found": return t("Conversation not found");
    case "it was kept since you looked": return t("it was kept since you looked");
    case "Idle time must be between a minute and 30 days": return t("Idle time must be between a minute and 30 days");
    default: return message;
  }
}
