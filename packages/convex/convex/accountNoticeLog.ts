// The log of the account mail (account_notice_mails): who an entry stands for, and what becomes of it when an account
// is deleted.

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { sha256Hex } from "./lib/hash";

export const normalAddress = (address: string | undefined) => (address ?? "").trim().toLowerCase();

/** The accounts among `ids` that exist and have this address now, in the order given. */
export async function addressHolders(ctx: QueryCtx, ids: Id<"users">[], address_hash: string): Promise<Doc<"users">[]> {
  const holders: Doc<"users">[] = [];
  for (const id of ids) {
    const user = await ctx.db.get(id);
    if (user?.email && (await sha256Hex(normalAddress(user.email))) === address_hash) holders.push(user);
  }
  return holders;
}

/** Takes a deleted account out of the log. A row stands for an address, so it stays with the accounts that still have
 *  the address, and goes when there is none. */
export async function forgetNoticeAccount(ctx: MutationCtx, userId: Id<"users">): Promise<void> {
  // No index reaches into same_address. The table holds one mail per person of one send.
  const rows = await ctx.db.query("account_notice_mails").collect();
  for (const row of rows) {
    const ids = [row.user_id, ...(row.same_address ?? [])];
    if (!ids.includes(userId)) continue;
    const [first, ...rest] = await addressHolders(ctx, ids.filter((id) => id !== userId), row.address_hash);
    if (first) await ctx.db.patch(row._id, { user_id: first._id, same_address: rest.map((u) => u._id) });
    else await ctx.db.delete(row._id);
  }
}
