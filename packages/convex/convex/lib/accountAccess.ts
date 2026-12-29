// Everything that acts as an account without signing in again: its sessions, the CLI and daemon tokens, the agents
// connected over MCP and the paired phone. One list, for the two moments all of it has to end: the account being
// deleted (accountDelete.ts), and its address being proven for the first time after a password sign-up (auth.ts).
import type { Id } from "../_generated/dataModel";

/** (table, index, field) of the rows that let someone act as the account. The index leads on the field. */
export const ACCESS_ROWS: ReadonlyArray<readonly [string, string, string]> = [
  ["authSessions", "userId", "userId"],
  ["api_tokens", "by_user_id", "user_id"],
  ["mcp_grants", "by_user", "user_id"],
];

/**
 * A password sign-up does not prove the address, so until someone does, whoever made the account may not be the
 * person who holds it. When the holder proves it with an emailed code, what was handed out before ends: each of
 * their machines signs in again. An account with a Google, GitHub or Apple sign-in was proven by that already.
 */
export async function endUnprovenAccess(ctx: { db: any }, userId: Id<"users">): Promise<boolean> {
  const accounts = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q: any) => q.eq("userId", userId)).collect();
  if (accounts.some((a: any) => a.provider !== "password")) return false;
  for (const [table, index, field] of [...ACCESS_ROWS, ["phone_links", "by_user", "user_id"] as const]) {
    for (const row of await ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, userId)).collect()) await ctx.db.delete(row._id);
  }
  await ctx.db.patch(userId, { push_token: undefined, voip_push_token: undefined });
  return true;
}
