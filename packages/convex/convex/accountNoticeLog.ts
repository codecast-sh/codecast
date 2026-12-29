// What becomes of the log of the account mail (account_notice_mails) when an account is deleted.

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";

/** Takes a deleted account out of the log. A row stands for an address, so it moves to the next account that has the
 *  address, and goes when there is none. */
export async function forgetNoticeAccount(ctx: MutationCtx, userId: Id<"users">): Promise<void> {
  // No index reaches into same_address. The table holds one mail per person of one send.
  const rows = await ctx.db.query("account_notice_mails").collect();
  for (const row of rows) {
    const others = (row.same_address ?? []).filter((id) => id !== userId);
    if (row.user_id !== userId) {
      if (others.length !== (row.same_address ?? []).length) await ctx.db.patch(row._id, { same_address: others });
      continue;
    }
    let next: Doc<"users"> | null = null;
    while (!next && others.length) next = await ctx.db.get(others.shift()!);
    if (next) await ctx.db.patch(row._id, { user_id: next._id, same_address: others });
    else await ctx.db.delete(row._id);
  }
}
