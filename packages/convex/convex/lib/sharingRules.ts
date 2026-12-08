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
