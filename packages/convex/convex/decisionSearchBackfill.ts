// Fills decision_search (lib/decisionParkWake.ts) for the decisions answered
// before makeDecisionSearchDb kept it in step; every later write keeps it
// current by itself. Reads every answered decision once through
// by_status_created. Dry by default: a dry run counts what it would write, and
// how many answered cards each team holds. `auto` drains page by page.
//   packages/convex/run.sh decisionSearchBackfill:run '{"auto":true}'
//   packages/convex/run.sh decisionSearchBackfill:run '{"dryRun":false,"auto":true}'
// Run after decisionTeamBackfill over every answered row (since: 0), so the
// search rows carry the team each card routes to; a later team stamp re-derives
// its search row anyway.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { syncDecisionSearch } from "./lib/decisionParkWake";

export type SearchBackfillPage = { dryRun: boolean; scanned: number; inserted: number; replaced: number; deleted: number; noTeam: number; byTeam: Record<string, number>; done: boolean; cursor: string };

export async function searchBackfillPage(ctx: { db: any }, args: { dryRun: boolean; cursor: string | null; numItems: number }): Promise<SearchBackfillPage> {
  const page = await ctx.db.query("session_decisions")
    .withIndex("by_status_created", (q: any) => q.eq("status", "answered"))
    .paginate({ cursor: args.cursor, numItems: args.numItems });
  const out: SearchBackfillPage = { dryRun: args.dryRun, scanned: page.page.length, inserted: 0, replaced: 0, deleted: 0, noTeam: 0, byTeam: {}, done: page.isDone, cursor: page.continueCursor };
  for (const row of page.page as Doc<"session_decisions">[]) {
    if (row.team_id) out.byTeam[String(row.team_id)] = (out.byTeam[String(row.team_id)] ?? 0) + 1;
    else out.noTeam++;
    const did = await syncDecisionSearch(ctx.db, row._id, args.dryRun);
    if (did !== "same") out[did]++;
  }
  return out;
}

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.string()), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 100;
    const result = await searchBackfillPage(ctx, { dryRun, cursor: args.cursor ?? null, numItems });
    if (args.auto && !result.done) await ctx.scheduler.runAfter(0, internal.decisionSearchBackfill.run, { dryRun, numItems, cursor: result.cursor, auto: true });
    console.log(JSON.stringify({ decisionSearchBackfill: result }));
    return result;
  },
});
