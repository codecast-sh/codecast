// One-time backfill for ct-116517: issue sync feed rows follow the task's
// workspace (lib/issueSyncDelegation recordFeedEvent). It removes the issue
// rows in a team's feed whose task is filed in another workspace. A row whose
// task no longer exists has no workspace to follow, so it goes too, counted
// apart as `taskGone`; the provider still holds the issue. Git and ingestion
// rows are left alone. A second run finds nothing.
// Run it after deploy.sh:
//   packages/convex/run.sh issueFeedWorkspaceBackfill:run                      (dry run)
//   packages/convex/run.sh issueFeedWorkspaceBackfill:run '{"dryRun":false}'
// One run walks every team's feed page by page and returns the totals.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { resolveWorkspaceKey, workspaceKey } from "./lib/accessKeys";

type Found = { provider: string; otherWorkspace: number; taskGone: number };
type Page = { found: Found[]; scanned: number; issueRows: number; done: boolean; cursor: string };
type Totals = { dryRun: boolean; scanned: number; issueRows: number; found: Array<Found & { team_id: Id<"teams"> }> };

export const teams = internalQuery({
  args: {},
  handler: async (ctx): Promise<Id<"teams">[]> => (await ctx.db.query("teams").collect()).map((t) => t._id),
});

export const page = internalMutation({
  args: { team_id: v.id("teams"), dryRun: v.boolean(), cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, args): Promise<Page> => {
    const key = workspaceKey({ type: "team", teamId: args.team_id });
    const rows = await ctx.db
      .query("external_events")
      .withIndex("by_team_source_created", (q) => q.eq("team_id", args.team_id).eq("source_id", undefined))
      .paginate({ cursor: args.cursor, numItems: args.numItems });
    const found = new Map<string, Found>();
    let issueRows = 0;
    for (const row of rows.page) {
      // Only recordFeedEvent stores `issue`.
      if (!row.issue) continue;
      issueRows++;
      const task = row.task_id ? await ctx.db.get(row.task_id) : null;
      // A task from before the stored key is judged by the key it would be given, as canAccessTask judges it.
      if (task && (await resolveWorkspaceKey(ctx, task)) === key) continue;
      const count = found.get(row.issue.provider) ?? { provider: row.issue.provider, otherWorkspace: 0, taskGone: 0 };
      count[task ? "otherWorkspace" : "taskGone"]++;
      found.set(count.provider, count);
      if (!args.dryRun) await ctx.db.delete(row._id);
    }
    return { found: [...found.values()], scanned: rows.page.length, issueRows, done: rows.isDone, cursor: rows.continueCursor };
  },
});

export const run = internalAction({
  args: { dryRun: v.optional(v.boolean()), numItems: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Totals> => {
    const dryRun = args.dryRun ?? true;
    const totals: Totals = { dryRun, scanned: 0, issueRows: 0, found: [] };
    const teamIds: Id<"teams">[] = await ctx.runQuery(internal.issueFeedWorkspaceBackfill.teams, {});
    for (const team_id of teamIds) {
      const byProvider = new Map<string, Found & { team_id: Id<"teams"> }>();
      let cursor: string | null = null;
      for (;;) {
        const got: Page = await ctx.runMutation(internal.issueFeedWorkspaceBackfill.page, { team_id, dryRun, cursor, numItems: args.numItems ?? 200 });
        totals.scanned += got.scanned;
        totals.issueRows += got.issueRows;
        for (const f of got.found) {
          const sum = byProvider.get(f.provider) ?? { team_id, provider: f.provider, otherWorkspace: 0, taskGone: 0 };
          sum.otherWorkspace += f.otherWorkspace;
          sum.taskGone += f.taskGone;
          byProvider.set(f.provider, sum);
        }
        if (got.done) break;
        cursor = got.cursor;
      }
      totals.found.push(...byProvider.values());
    }
    return totals;
  },
});
