// What the server reads of a session's end for Delete now, in one place for the read the window makes before it asks and the delete
// that confirms it (sessionDelete.readForPress, sessionDelete.deleteTemporaryNow). Both sign the same rows with the same function, so
// a press that names the signature of one read matches the other only when nothing the signature reads has moved.
//
// What the signature covers, with the revision: an edit to a message is either inside the rows signed here or raises the
// conversation's transcript_revision. messages.ts raises the revision for an edit to a row older than the conversation's `updated_at`
// by OLD_ROW_EDIT_MARGIN_MS, so every edit that does not is to a row within that margin of `updated_at`. The signature reads what every
// row says within the same margin of the earlier of the newest row and `updated_at` (never fewer, however far a clock runs ahead), and
// the id and place of every row of the newest PRESS_PAGE_ROWS, so a row that lands or leaves anywhere in the page moves it whatever the
// message count says. The rows behind the page that are still inside the margin are signed too, up to MAX_SIGNED_ROWS rows in all and MAX_SIGNED_CHARS
// of text. A session with more than that inside the margin cannot be signed, and a Delete now on it is refused rather than risk an
// edit among them that nothing would show (`signature` is null).
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { contentOf } from "@codecast/shared/contracts/temporaryReview";

/** An edit to a row this far behind the conversation head bumps conversations.transcript_revision (messages.ts). */
export const OLD_ROW_EDIT_MARGIN_MS = 120_000;
/** The newest page a press reads and shows: the rows the window must hold before it asks. */
export const PRESS_PAGE_ROWS = 200;

const fnv = (s: string, seed: number): string => {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, "0");
};

/** The signature of the newest page: how many rows, and a digest of each row's id and place, and of what it says for the rows at or
 *  after `floor`. The rows behind the floor are the transcript revision's for an edit, so the signature does not read them; but their
 *  ids and places are signed, so a row that lands among them or leaves them moves the signature whatever the count says. */
export function signRows(rows: readonly Doc<"messages">[], floor: number): string {
  const text = [...rows]
    .sort((a, b) => a.timestamp - b.timestamp || (String(a._id) < String(b._id) ? -1 : 1))
    .map((m) => `${String(m._id)}@${m.timestamp}${m.timestamp >= floor ? `:${contentOf(m as never)}` : ""}`)
    .join("|");
  return `${rows.length}.${fnv(text, 0x811c9dc5)}${fnv(text, 0x01000193)}`;
}

/** The most rows a press signs: the page, and the rows inside the margin that lie behind it. A session with more rows than this inside
 *  the margin of its newest row cannot be signed, and a Delete now on it is refused. */
export const MAX_SIGNED_ROWS = 600;
/** The most text the rows inside the margin may hold (what the signature reads of each row, in characters): the read stays a few
 *  megabytes whatever the rows weigh (a tool result can be a hundred kilobytes), so a heavy session is refused before the read fails.
 *  The rows of the page behind the margin are not counted: the signature reads only their id and place. */
export const MAX_SIGNED_CHARS = 3_000_000;

/** What a window shows from: its oldest row, by id and time. The id says where the row sits among rows of one time; the time is all there
 *  is to go by when the server no longer holds the row (deleted, or a local id it never had). */
export type RangeStart = { id: string; timestamp: number };
/** The most rows read behind the page for a range, and the most text they hold (what the rows say, in characters): the range has a
 *  budget of its own, so the whole read (the page, the signed rows and the range) stays about two thousand rows and a few megabytes,
 *  well inside a transaction. A window that reaches further back is told the range was not read. */
export const MAX_RANGE_ROWS = 1_000;
export const MAX_RANGE_CHARS = 1_500_000;

/** The newest page of the session (newest first) and its signature; null when more rows lie inside the margin than MAX_SIGNED_ROWS, or
 *  they weigh more than MAX_SIGNED_CHARS. The rows behind the page that lie inside the margin are signed with it (an edit to one of them
 *  is a change the person did not see), so the page the window holds is all it has to show for the signature to match.
 *  With `from` (the oldest row a window shows) it also returns the rows from there up to the page, newest first, from the same read:
 *  `range.complete` is false when the budget ended the read before `from`, and the rows are then not given. `range.older` is true when
 *  a row of the session lies before `from` (in the order the rows are read in, or by time when the server does not hold the row): a
 *  window that says nothing is above its oldest row while one is has not seen the whole session, however well it matches from there up. */
export async function pressTail(ctx: Pick<QueryCtx, "db">, conversation: Pick<Doc<"conversations">, "_id" | "updated_at">, from?: RangeStart): Promise<{ page: Doc<"messages">[]; hasMoreAbove: boolean; signature: string | null; range?: { rows: Doc<"messages">[]; complete: boolean; older: boolean } }> {
  const anchorId = from ? ctx.db.normalizeId("messages", from.id) : null;
  const held = anchorId ? await ctx.db.get(anchorId) : null;
  // The row's own place, when the server holds it in this session; else its time, and the range takes every row from that time on.
  const anchor = held && held.conversation_id === conversation._id ? held : null;
  const read: Doc<"messages">[] = [];
  let floor = 0;
  let chars = 0;
  let rangeChars = 0;
  let tooMany = false;
  let reached = !from;
  let cut = false;
  let older = false;
  // Newest first, and read as far as the margin goes: no further than the page and one row more (is there more above?) unless the
  // rows right behind the page are still inside the margin of the newest row, or a range is not reached yet.
  for await (const m of ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversation._id)).order("desc")) {
    if (!read.length) floor = Math.min(m.timestamp, conversation.updated_at ?? m.timestamp) - OLD_ROW_EDIT_MARGIN_MS;
    // A row read after the one the window starts at, or (a row the server does not hold) dated before its time, is older than the window.
    if (from && (anchor ? reached : m.timestamp < from.timestamp)) older = true;
    if (!anchor && from && m.timestamp < from.timestamp) reached = true;
    const signs = read.length <= PRESS_PAGE_ROWS || m.timestamp >= floor;
    if (!signs && reached) break;
    read.push(m);
    if (anchor && m._id === anchor._id) reached = true;
    if (m.timestamp >= floor) chars += contentOf(m as never).length;
    if (read.length > PRESS_PAGE_ROWS) rangeChars += contentOf(m as never).length;
    if (signs && (read.length > MAX_SIGNED_ROWS || chars > MAX_SIGNED_CHARS)) { tooMany = true; cut = !reached; break; }
    if (!reached && (read.length - PRESS_PAGE_ROWS > MAX_RANGE_ROWS || rangeChars > MAX_RANGE_CHARS)) { cut = true; break; }
  }
  const page = read.slice(0, PRESS_PAGE_ROWS);
  const signed = read.filter((m, i) => i < PRESS_PAGE_ROWS || m.timestamp >= floor);
  // The rows behind the page from `from` on (none when `from` is in the page).
  const at = anchor ? read.findIndex((m) => m._id === anchor._id) : -1;
  const rows = !from ? [] : anchor ? (at >= PRESS_PAGE_ROWS ? read.slice(PRESS_PAGE_ROWS, at + 1) : []) : read.slice(PRESS_PAGE_ROWS).filter((m) => m.timestamp >= from!.timestamp);
  return { page, hasMoreAbove: read.length > PRESS_PAGE_ROWS, signature: tooMany ? null : signRows(read.length ? signed : [], floor), ...(from ? { range: { rows: cut ? [] : rows, complete: !cut, older: cut || older } } : {}) };
}
