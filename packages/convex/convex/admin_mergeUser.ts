import { internalMutation } from "./functions";
import { v } from "convex/values";
import { patchCommentWithRevision } from "./commentViewWrites";
import { getComment } from "./commentStore";
import { commentIdOf, isConversationComment } from "./lib/conversationCommentRows";
import { moveBookmarkPrincipalWithRevision } from "./bookmarkViewWrites";
import { USER_REFS } from "./lib/userRefs";

// Tables we deliberately skip because they have no user-keyed index and are
// too large to scan within one mutation's read budget. The caller gets a
// `skipped_tables` field listing them so the gap is visible — typically
// these only carry historical provenance and don't affect access checks.
const SKIPPED_LARGE_TABLES: Array<{ table: string; field: string; reason: string }> = [
  { table: "messages", field: "from_user_id", reason: "no index on optional field; messages table too large to scan" },
  { table: "notifications", field: "actor_user_id", reason: "no index on actor; large table" },
  { table: "task_history", field: "user_id", reason: "no index; potentially large" },
];

// Caps to keep one mutation under the 100MB read budget. Indexed tables can
// pull up to LIMIT matching rows; filter-scan tables are capped tighter
// because each call pays for a full-table read up to FILTER_SCAN_LIMIT.
const INDEXED_LIMIT = 1000;
const FILTER_SCAN_LIMIT = 200;

// Two revision domains collapse into one when principals merge. The merged
// head must be STRICTLY newer than anything either domain ever served —
// clients hold durable coverage from the old domain, and both an equal and a
// lower merged revision would wedge them (equal blocks access transitions by
// design; lower is rejected as moved-backwards). max(from, to) + 1 satisfies
// both, and the +1 also forces a refresh where content may have re-based.
async function mergeLocalViewHead(
  ctx: { db: any },
  row: { _id: string; contract_id: string; view_key: string; revision: number },
  toUserId: string,
): Promise<void> {
  const existing = await ctx.db
    .query("local_view_heads")
    .withIndex("by_principal_contract_view", (q: any) =>
      q
        .eq("principal_id", toUserId)
        .eq("contract_id", row.contract_id)
        .eq("view_key", row.view_key))
    .unique();
  const revision = Math.max(row.revision, existing?.revision ?? 0) + 1;
  if (existing) {
    await ctx.db.patch(existing._id, { revision, updated_at: Date.now() });
    await ctx.db.delete(row._id);
  } else {
    await ctx.db.patch(row._id, {
      principal_id: toUserId,
      revision,
      updated_at: Date.now(),
    });
  }
}

export const mergeDuplicateUser = internalMutation({
  args: {
    from_user_id: v.id("users"),
    to_user_id: v.id("users"),
    dry_run: v.boolean(),
    delete_source: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (args.from_user_id === args.to_user_id) {
      throw new Error("from_user_id must differ from to_user_id");
    }

    const from = await ctx.db.get(args.from_user_id);
    const to = await ctx.db.get(args.to_user_id);
    if (!from || !to) {
      throw new Error("from or to user not found");
    }
    if (from.email && to.email && from.email.toLowerCase() !== to.email.toLowerCase()) {
      throw new Error(
        `email mismatch — from=${from.email} to=${to.email}; aborting to avoid merging unrelated accounts`,
      );
    }

    const perTable: Record<string, number> = {};
    let totalUpdated = 0;
    let more = false;

    for (const { table, field, index } of USER_REFS) {
      let rows: any[];
      if (index) {
        rows = await ctx.db
          .query(table as any)
          .withIndex(index as any, (q: any) => q.eq(field, args.from_user_id))
          .take(INDEXED_LIMIT + 1);
        if (rows.length > INDEXED_LIMIT) {
          more = true;
          rows.length = INDEXED_LIMIT;
        }
      } else {
        rows = await ctx.db
          .query(table as any)
          .filter((q) => q.eq(q.field(field), args.from_user_id))
          .take(FILTER_SCAN_LIMIT + 1);
        if (rows.length > FILTER_SCAN_LIMIT) {
          more = true;
          rows.length = FILTER_SCAN_LIMIT;
        }
      }
      if (rows.length === 0) continue;
      const key = `${table}.${field}`;
      perTable[key] = (perTable[key] ?? 0) + rows.length;
      totalUpdated += rows.length;
      if (!args.dry_run) {
        for (const row of rows) {
          if (table === "bookmarks" && field === "user_id") {
            await moveBookmarkPrincipalWithRevision(ctx, row, args.to_user_id);
          } else if (table === "review_comments" && isConversationComment(row)) {
            // A conversation comment: its author moves through the comment
            // writer, so the conversation's comment view advances.
            const comment = await getComment(ctx, commentIdOf(row));
            if (comment) await patchCommentWithRevision(ctx, comment, { user_id: args.to_user_id });
          } else if (table === "local_view_heads") {
            await mergeLocalViewHead(ctx, row as any, args.to_user_id);
          } else {
            // A trigger is stamped, so the receiving account's open windows hear of it (triggerFeed.webListChanged).
            await ctx.db.patch(row._id, { [field]: args.to_user_id, ...(table === "agent_tasks" ? { touched_at: Date.now() } : {}) } as any);
          }
        }
      }
    }

    // users.muted_members — array of user ids. The list of users that could
    // have the source in their muted list is small (hundreds at most).
    const mutedScans = await ctx.db
      .query("users")
      .filter((q) => q.neq(q.field("muted_members"), undefined))
      .take(500);
    let mutedTouched = 0;
    for (const u of mutedScans) {
      const muted = (u as any).muted_members as string[] | undefined;
      if (!muted || !muted.includes(args.from_user_id)) continue;
      mutedTouched++;
      if (!args.dry_run) {
        const updated = muted.map((m) => (m === args.from_user_id ? args.to_user_id : m));
        await ctx.db.patch(u._id, { muted_members: updated } as any);
      }
    }
    if (mutedTouched > 0) {
      perTable["users.muted_members"] = mutedTouched;
      totalUpdated += mutedTouched;
    }

    let sourceDeleted = false;
    if (!args.dry_run && args.delete_source && !more) {
      // Refuse if any remaining row still references from_user_id.
      let stragglers = 0;
      for (const { table, field, index } of USER_REFS) {
        const row = index
          ? await ctx.db
              .query(table as any)
              .withIndex(index as any, (q: any) => q.eq(field, args.from_user_id))
              .first()
          : await ctx.db
              .query(table as any)
              .filter((q) => q.eq(q.field(field), args.from_user_id))
              .first();
        if (row) stragglers++;
      }
      if (stragglers > 0) {
        throw new Error(
          `cannot delete source user — ${stragglers} table(s) still reference ${args.from_user_id}`,
        );
      }
      await ctx.db.delete(args.from_user_id);
      sourceDeleted = true;
    }

    return {
      from: { _id: from._id, email: (from as any).email, name: (from as any).name },
      to: { _id: to._id, email: (to as any).email, name: (to as any).name },
      dry_run: args.dry_run,
      total_updated: totalUpdated,
      per_table: perTable,
      more,
      source_deleted: sourceDeleted,
      skipped_tables: SKIPPED_LARGE_TABLES,
    };
  },
});
