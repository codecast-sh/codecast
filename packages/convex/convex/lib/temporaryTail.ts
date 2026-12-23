// What the server reads of a session's end for Delete now, in one place for the read the window makes before it asks and the delete
// that confirms it (conversations.readForPress, sessionDelete.deleteTemporaryNow). Both sign the same rows with the same function, so
// a press that names the signature of one read matches the other only when nothing the signature reads has moved.
//
// What the signature covers, with the revision: an edit to a message is either inside the rows signed here or raises the
// conversation's transcript_revision. messages.ts raises the revision for an edit to a row older than the conversation's `updated_at`
// by OLD_ROW_EDIT_MARGIN_MS, so every edit that does not is to a row within that margin of `updated_at`. The signature reads what every
// row says within the same margin of the earlier of the newest row and `updated_at` (never fewer, however far a clock runs ahead), and
// the id and place of every row of the newest PRESS_PAGE_ROWS, so a row that lands or leaves anywhere in the page moves it whatever the
// message count says. A session with more rows than that inside the margin cannot be signed, and a Delete now on it is refused
// rather than risk an edit among them that nothing would show (`signature` is null).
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

/** The newest page of the session (newest first) and its signature; null when more rows than a page lie inside the margin. */
export async function pressTail(ctx: Pick<QueryCtx, "db">, conversation: Pick<Doc<"conversations">, "_id" | "updated_at">): Promise<{ page: Doc<"messages">[]; hasMoreAbove: boolean; signature: string | null }> {
  const read = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversation._id))
    .order("desc")
    .take(PRESS_PAGE_ROWS + 1);
  if (!read.length) return { page: [], hasMoreAbove: false, signature: signRows([], 0) };
  const floor = Math.min(read[0].timestamp, conversation.updated_at ?? read[0].timestamp) - OLD_ROW_EDIT_MARGIN_MS;
  const inMargin = read.filter((m) => m.timestamp >= floor);
  return { page: read.slice(0, PRESS_PAGE_ROWS), hasMoreAbove: read.length > PRESS_PAGE_ROWS, signature: inMargin.length > PRESS_PAGE_ROWS ? null : signRows(read.slice(0, PRESS_PAGE_ROWS), floor) };
}
