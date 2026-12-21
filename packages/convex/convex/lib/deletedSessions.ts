// Leaf helper for the deleted-session tombstone (schema `deleted_sessions`,
// written by sessionDelete.ts). Kept out of sessionDelete.ts so
// conversations.ts can read it without importing a module that imports it.
//
// An expired temporary session counts as deleted too, from the moment it
// expires: its rows wait a day for a Keep, and until then a re-sync or a
// re-scan of the transcript on the owner's machine must not bring it back.
//
// The id a daemon scans is the one on its machine, which is not always the one
// the temporary row copied when the session was marked: a web or phone start
// carries a stub id until the daemon links the real one. So an expired session
// is found three ways: the tombstone (every id the session ever had), the
// temporary row's id, and the conversation itself, looked up by whatever id it
// holds now.
export async function isDeletedSession(ctx: { db: any }, userId: string, sessionId: string): Promise<boolean> {
  const row = await ctx.db
    .query("deleted_sessions")
    .withIndex("by_user_session", (q: any) => q.eq("user_id", userId).eq("session_id", sessionId))
    .first();
  if (row) return true;
  const temporary = await ctx.db
    .query("temporary_sessions")
    .withIndex("by_user_session", (q: any) => q.eq("user_id", userId).eq("session_id", sessionId))
    .first();
  if (temporary && (temporary.phase === "expired" || temporary.phase === "deleting")) return true;
  const holders = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId)).take(5);
  return holders.some((c: any) => String(c.user_id) === String(userId) && c.temporary_expired_at !== undefined && c.temporary_expired_at !== null);
}
