import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { keptWorkspaces } from "./recordsKept";
import { bumpRedaction } from "./secretApprovals";

/** Versions past their 7 days (crons.ts), a page at a time. Those of a workspace whose records are being kept stay, off the
 *  secret's count like the rest; the pages go on behind them by cursor, so they never fill the next one. */
export async function purgeExpiredVersionPage(ctx: MutationCtx, args: { cursor?: string; bound?: number }): Promise<{ purged: number }> {
  const kept = await keptWorkspaces(ctx, "the purge of expired secret versions");
  if (!kept) return { purged: 0 };
  const bound = args.bound ?? Date.now();
  const page = await ctx.db.query("secret_versions").withIndex("by_expires_at", (q: any) => q.lte("expires_at", bound)).paginate({ cursor: args.cursor ?? null, numItems: 200 });
  const changed = new Set<string>();
  let purged = 0;
  for (const ver of page.page) {
    const stays = kept.has(ver.workspace);
    if (stays && ver.kept) continue;
    if (stays) await ctx.db.patch(ver._id, { kept: true });
    else {
      await ctx.db.delete(ver._id);
      if (ver.value_id) await ctx.db.delete(ver.value_id);
      purged++;
    }
    if (ver.kept) continue;
    const row = await ctx.db.get(ver.secret_id);
    if (row) await ctx.db.patch(row._id, { version_count: Math.max(0, (row.version_count ?? 1) - 1) });
    changed.add(ver.workspace);
  }
  // The redaction feed carries live versions; one gone changes what it holds.
  for (const workspace of changed) await bumpRedaction(ctx, workspace);
  if (!page.isDone) await ctx.scheduler.runAfter(5_000, internal.secrets.purgeExpiredVersions, { cursor: page.continueCursor, bound });
  return { purged };
}
