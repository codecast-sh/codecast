// Leaf helper for the deleted-session tombstone (schema `deleted_sessions`,
// written by sessionDelete.ts). Kept out of sessionDelete.ts so
// conversations.ts can read it without importing a module that imports it.
//
// An expired temporary session counts as deleted too, from the moment it
// expires: its rows wait a day for a Keep, and until then a re-sync or a
// re-scan of the transcript on the owner's machine must not bring it back.
export async function isDeletedSession(ctx: { db: any }, userId: string, sessionId: string): Promise<boolean> {
  const row = await ctx.db
    .query("deleted_sessions")
    .withIndex("by_user_session", (q: any) => q.eq("user_id", userId).eq("session_id", sessionId))
    .first();
  if (row) return true;
  const expired = await ctx.db
    .query("temporary_sessions")
    .withIndex("by_user_session", (q: any) => q.eq("user_id", userId).eq("session_id", sessionId))
    .first();
  return expired?.phase === "expired";
}
