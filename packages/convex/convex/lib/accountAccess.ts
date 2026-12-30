// Everything that acts as an account without signing in again: its sessions, the CLI and daemon tokens, the agents
// connected over MCP and the paired phone. One list, for the two moments we revoke access: the account being
// deleted (accountDelete.ts), and its address being proven for the first time after a password sign-up (auth.ts and emailProof.ts).
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

/** (table, index, field) of the rows that let someone act as the account. The index leads on the field. */
export const ACCESS_ROWS: ReadonlyArray<readonly [string, string, string]> = [
  ["authSessions", "userId", "userId"],
  ["api_tokens", "by_user_id", "user_id"],
  ["mcp_grants", "by_user", "user_id"],
];

// Providers that only hand us an email they have verified. Google is not one: it says which kind it is, and a verified
// one is stamped on the account row at sign-in.
const VERIFYING_PROVIDERS = new Set(["github", "apple", "apple-native"]);

/** Provider evidence alone, independent of the verification timestamp. */
export async function providerProvesEmail(ctx: any, user: Doc<"users">): Promise<boolean> {
  const accounts = await ctx.db
    .query("authAccounts")
    .withIndex("userIdAndProvider", (q: any) => q.eq("userId", user._id))
    .collect();
  const email = user.email?.trim().toLowerCase();
  if (!email) return false;
  // Legacy GitHub and Apple rows can lack the stamp. An explicit address
  // always takes precedence, including when it belongs to a different mailbox.
  return accounts.some((a: Doc<"authAccounts">) => a.emailVerified == null
    ? VERIFYING_PROVIDERS.has(a.provider)
    : a.emailVerified.trim().toLowerCase() === email);
}

/** Check the evidence from before the code was redeemed. The auth callback
 * runs after the timestamp is set, but before the provider account is updated. */
export async function endUnprovenAccess(ctx: { db: any; scheduler: any }, user: Doc<"users">, provingSession?: Id<"authSessions"> | null): Promise<void> {
  if (await providerProvesEmail(ctx, user)) return;
  const userId = user._id;
  for (const [table, index, field] of [...ACCESS_ROWS, ["phone_links", "by_user", "user_id"] as const]) {
    for (const row of await ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, userId)).collect()) {
      if (table === "authSessions" && row._id === provingSession) continue;
      await ctx.db.delete(row._id);
      if (table === "authSessions") await ctx.scheduler.runAfter(0, internal.refreshSecrets.forget, { session_id: row._id });
    }
  }
  await ctx.db.patch(userId, { push_token: undefined, voip_push_token: undefined });
}
