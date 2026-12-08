import type { Id } from "../_generated/dataModel";
import type { DirectoryMapping } from "../privacy";

// Whose sharing rules a session follows: the person who started it. A
// session launched on another account's machine (a team box's agent account)
// is run by that account, which has no folder or repository rules of its own,
// so reading the runner's rules left every such session private. author_user_id
// names that person; absent, the runner started it.
export async function sharingRulesFor(
  ctx: { db: any },
  conversation: { user_id: Id<"users">; author_user_id?: Id<"users"> },
): Promise<DirectoryMapping[]> {
  const ruleOwner = conversation.author_user_id ?? conversation.user_id;
  return await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", ruleOwner))
    .collect();
}

// One page of the sessions a person started on another account's machine (a
// team box runs them as its agent account), read through conversations'
// by_author index. They follow that person's rules, so a change to the rules
// must revisit them too (users.ts backfill, "authored" pass): otherwise taking
// a rule away or locking a folder leaves them shared. Rows the person runs
// are the other passes' work.
export async function authoredSessionsPage(ctx: { db: any }, userId: Id<"users">, cursor?: string, numItems = 400) {
  const page = await ctx.db
    .query("conversations")
    .withIndex("by_author", (q: any) => q.eq("author_user_id", userId))
    .paginate({ cursor: (cursor || null) as any, numItems });
  return {
    page: page.page.filter((conv: any) => String(conv.user_id) !== String(userId)),
    isDone: page.isDone,
    continueCursor: page.continueCursor,
  };
}

// A session someone else started on this account's machine follows that
// person's rules, so a rule change by the machine's account skips it: the
// author's own "authored" pass (the backfill's last, after the path and
// repository passes) resolves it.
export function startedByAnother(conv: { author_user_id?: Id<"users"> }, userId: Id<"users">): boolean {
  return !!conv.author_user_id && String(conv.author_user_id) !== String(userId);
}
