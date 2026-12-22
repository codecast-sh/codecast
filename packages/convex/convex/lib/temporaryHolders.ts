// Who holds a session id now. A leaf with no imports, read by the purge (lib/temporarySessions.ts) and by the list the daemon
// reads (sessionDelete.temporaryTombstones): a tombstone tells a daemon that files named by the id may go and that the id
// stops syncing, so an id an ordinary conversation of the same person holds now (a resumed or reused id, one linked
// after the tombstone was written) must never be on it.

type Ctx = { db: any };

/** Holders a purge reads of one id before it counts the id as held. */
export const HOLDER_READ_CAP = 100;
/** Holders a listing reads of one id: a page lists up to a hundred ids, so the cap is lower, and past it the id counts as held. */
export const LIST_HOLDER_READ_CAP = 20;

/** Another conversation of this person holds `sessionId` now. `own` is the conversation the tombstone came from. Every holder is read
 *  (the index is on the id alone, and the first one may be someone else's), and more holders than `cap` counts as held: fail closed. */
export async function heldByAnotherConversation(ctx: Ctx, userId: unknown, sessionId: string, own: unknown, cap = HOLDER_READ_CAP): Promise<boolean> {
  const holders = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId)).take(cap + 1);
  if (holders.length > cap) return true;
  return holders.some((c: any) => String(c.user_id) === String(userId) && String(c._id) !== String(own));
}
