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

/** How far behind its newest message a session's tail reaches, and how many messages at most. The margin is the one convex
 *  messages.ts OLD_ROW_EDIT_MARGIN_MS draws: an edit to a row further behind the conversation head bumps `transcript_revision`, which a
 *  press names, so everything a press must see for itself is inside it. */
export const TAIL_MARGIN_MS = 120_000;
export const TAIL_ROWS = 32;

type TailMessage = {
  _id: unknown; timestamp: number; content?: string | null; thinking?: string | null;
  tool_calls?: ReadonlyArray<{ input?: unknown }> | null; tool_results?: ReadonlyArray<{ content?: unknown }> | null;
  _creationTime?: number; role?: string; message_uuid?: string | null; images?: unknown; subtype?: string | null;
};

const textLength = (s: unknown): number => (typeof s === "string" ? s.length : 0);

/** What one message is signed by: the lengths of everything that grows or lands under its id (its text, its thinking, each tool call's
 *  input and each tool result's content), and how many calls and results there are. */
export function messageSig(m: Omit<TailMessage, "_id" | "timestamp">): string {
  const calls = m.tool_calls ?? [];
  const results = m.tool_results ?? [];
  return [textLength(m.content), textLength(m.thinking), calls.length, calls.reduce((n, c) => n + textLength(c?.input), 0), results.length, results.reduce((n, r) => n + textLength(r?.content), 0)].join(".");
}

const fnv = (s: string, seed: number): string => {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, "0");
};

/** The messages a tail signature covers: those within TAIL_MARGIN_MS of the newest, the newest TAIL_ROWS of them, cut between
 *  timestamps (never through a group that shares one). Only the newest TAIL_ROWS + 1 rows decide it, so the server reads that many. */
function tailOf<T extends TailMessage>(rows: readonly T[]): T[] {
  const sorted = [...rows].sort((a, b) => b.timestamp - a.timestamp);
  if (!sorted.length) return [];
  const floor = sorted[0].timestamp - TAIL_MARGIN_MS;
  const inMargin = sorted.filter((m) => m.timestamp >= floor);
  const boundary = inMargin.length > TAIL_ROWS ? inMargin[TAIL_ROWS].timestamp : -Infinity;
  return inMargin.filter((m) => m.timestamp > boundary).sort((a, b) => a.timestamp - b.timestamp || (String(a._id) < String(b._id) ? -1 : 1));
}

/** The signature of a session's tail, by what the person's window and the server both hold: the count, and a digest of each message's id
 *  and signature. Both sides compute it from rows as they hold them, so a message that arrived, grew, lost its thinking or got its tool
 *  result since the window looked changes it, whichever message near the head it was. */
export function tailSignature(rows: readonly TailMessage[]): string {
  const tail = tailOf(rows);
  const text = tail.map((m) => `${String(m._id)}:${messageSig(m)}`).join("|");
  return `${tail.length}.${fnv(text, 0x811c9dc5)}${fnv(text, 0x01000193)}`;
}

/** The signature of a tail as a window that drops replayed rows holds it. A batch sent again with no message uuids leaves two rows of
 *  the same words at the same time on the server, and the window keeps one (its replay key: the uuid, or else every field of the row).
 *  Reading the server's rows the same way, oldest first and the first of each kept, gives the signature that window can name. */
export function tailSignatureWithoutReplays(rows: readonly TailMessage[]): string {
  const seen = new Set<string>();
  const kept = [...rows].sort((a, b) => a.timestamp - b.timestamp || (a._creationTime ?? 0) - (b._creationTime ?? 0)).filter((m) => {
    const key = m.message_uuid ? `uuid:${m.message_uuid}` : `exact:${JSON.stringify([m.role, m.timestamp, m.content || "", m.thinking || "", m.tool_calls || null, m.tool_results || null, m.images || null, m.subtype || ""])}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return tailSignature(kept);
}

type HeldMessage = TailMessage & { _isOptimistic?: boolean; _isQueued?: boolean; _isLocalQueue?: boolean; _isFailed?: boolean; _isSettled?: boolean };

/** What a window's loaded messages were last in step with: the count and transcript revision one server answer carried together with the
 *  rows it described, and how many rows the window held then (the rest of the count is older than the window). Only a read that
 *  carries them stamps one (stampWitness), and a later read moves it on only when the window grew by as many rows as the count did at
 *  the same revision (moveWitness). The list row's live count is never one: it runs ahead of the rows a window holds whenever a message
 *  lands below the newest row it has (a machine whose clock runs ahead), and a press that named it deleted work the window never showed. */
export type TranscriptWitness = { count: number; revision: number; held: number };

/** The count and revision a server answer about a session's messages carries (listMessages, listMessagesTail, getNewMessages). */
export type TranscriptAnswer = { message_count?: number; transcript_revision?: number } | null | undefined;

/** The witness of a read that replaced the window: `held` is how many rows the read returned. Undefined when the answer carries no
 *  count (an older server): the window then has no witness and a Delete now on it is refused as "not loaded". */
export function stampWitness(answer: TranscriptAnswer, held: number): TranscriptWitness | undefined {
  if (typeof answer?.message_count !== "number" || typeof answer.transcript_revision !== "number") return undefined;
  return { count: answer.message_count, revision: answer.transcript_revision, held };
}

/** The witness after a read that added to the window, which now holds `held` rows. At one revision the count only grows by messages
 *  added, so the window is in step with the answer when it grew by as many rows as the count did; a message added below the rows the
 *  window holds (a clock ahead) or sent twice, a removal (the revision moves) and a partial page leave the witness where it was, behind
 *  the live row, and the press names that. */
export function moveWitness(witness: TranscriptWitness | undefined, answer: TranscriptAnswer, held: number): TranscriptWitness | undefined {
  const next = stampWitness(answer, held);
  if (!witness || !next) return witness;
  if (next.revision !== witness.revision || held - witness.held !== next.count - witness.count) return witness;
  return next;
}

/** Whether the window's loaded messages are not in step with the live count and revision (or were never read with them). */
export function witnessBehind(witness: TranscriptWitness | undefined, count: number, revision: number): boolean {
  return !witness || witness.count !== count || witness.revision !== revision;
}

/** What Delete now names of the messages a window holds (convex lib/temporaryPress messagesSame): the count and revision its loaded
 *  messages were last in step with, and the signature of the tail it has loaded. A streaming message grows under one id, a deleted
 *  message can be replaced by another without the count moving, and an edit near the head bumps no revision, so the count alone is
 *  not enough. A window with no witness names nothing, which the server reads as "saw nothing". A window that holds only part of the
 *  tail (it loaded neither everything nor rows older than the margin, such as one opened on a search hit) cannot say what the end
 *  holds and names no tail, which never matches. */
export function messagesWitness(witness: Pick<TranscriptWitness, "count" | "revision"> | null | undefined, loaded: readonly HeldMessage[] | undefined, replaysDropped = 0): { messages: number | null; transcript: number | null; tail: string | null } {
  if (!witness) return { messages: null, transcript: null, tail: null };
  // A message the window wrote and the server has not echoed has no row of the server's to compare.
  const held = (loaded ?? []).filter((m) => !m._isOptimistic && !m._isQueued && !m._isLocalQueue && !m._isFailed && !m._isSettled);
  const count = witness.count;
  const newest = held.reduce((t, m) => Math.max(t, m.timestamp), -Infinity);
  const older = held.filter((m) => m.timestamp < newest - TAIL_MARGIN_MS).length;
  // Whole: everything the session has, or a row beyond the margin (so nothing inside it is missing), or more rows inside it than a tail reads.
  // `replaysDropped`: rows of the last full read the window dropped as sent twice (the count still has them).
  const whole = held.length + replaysDropped >= count || older > 0 || held.length - older > TAIL_ROWS;
  return { messages: count, transcript: witness.revision, tail: whole ? tailSignature(held) : null };
}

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
