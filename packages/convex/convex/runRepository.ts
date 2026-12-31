// The repository a workflow run works in (workflow_runs.repository): stamped at create from the run's folder, so a
// workspace whose repositories each have their own flow of one name counts a run on its own (web flowPool flowOfRun).
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { normalizeRepository } from "./lib/gitRefs";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";

/** The repository a run started in this folder works in, from the sessions recorded there or above it. */
export async function runRepository(ctx: { db: any }, userId: Id<"users">, folder: string | undefined): Promise<{ repository?: string }> {
  const recorded = await recordedRepoForFolder(ctx, userId, folder ?? null);
  const repository = repositoryKeyOfRemote(recorded?.git_remote_url);
  return repository ? { repository: normalizeRepository(repository) } : {};
}

/**
 * Runs from before `repository`, the newest first: each stamped from its folder, as a new run is. A run that has one,
 * or whose folder names none, is left. Dry unless `dry` is false; `auto` schedules the next page, back to `since`.
 */
export const backfill = internalMutation({
  args: { dry: v.optional(v.boolean()), auto: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), since: v.optional(v.number()), page: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const since = args.since ?? Date.now() - 30 * 86_400_000;
    const page = await ctx.db.query("workflow_runs").withIndex("by_creation_time", (q) => q.gt("_creationTime", since)).order("desc").paginate({ cursor: args.cursor ?? null, numItems: args.page ?? 50 });
    const byFolder = new Map<string, { repository?: string }>();
    let stamped = 0;
    let unknown = 0;
    for (const r of page.page) {
      if (r.repository || !r.project_path) continue;
      const at = `${r.user_id}|${r.project_path}`;
      if (!byFolder.has(at)) byFolder.set(at, await runRepository(ctx, r.user_id, r.project_path));
      const found = byFolder.get(at)!;
      if (!found.repository) { unknown++; continue; }
      stamped++;
      if (args.dry === false) await ctx.db.patch(r._id, found);
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).runRepository.backfill, { ...args, since, cursor: page.continueCursor });
    return { dry: args.dry !== false, scanned: page.page.length, stamped, unknown, cursor: page.isDone ? null : page.continueCursor };
  },
});
