// One-time backfill for ct-119029: the team of the pull request on every session's pr_status written before the field
// held it (lib/prStatusReaders). Until then such a line shows to the session's own person alone. It walks the pull
// requests that have a session and touches nothing else on the session. A second run changes nothing. Run it after deploy.sh:
//   packages/convex/run.sh prStatusTeamBackfill:run '{"auto":true}'                   (dry run; the last page's log has the totals)
//   packages/convex/run.sh prStatusTeamBackfill:run '{"dryRun":false,"auto":true}'
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";

const ZERO = { filled: 0, already: 0, other_pull: 0, no_status: 0 };

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()),
    totals: v.optional(v.object({ filled: v.number(), already: v.number(), other_pull: v.number(), no_status: v.number() })),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 50;
    const totals = { ...(args.totals ?? ZERO) };
    const page = await ctx.db.query("pull_requests").withIndex("by_shepherd_conversation", (q) => q.gt("shepherd_conversation_id", undefined)).paginate({ cursor: args.cursor ?? null, numItems });
    for (const pr of page.page) {
      const status = (await ctx.db.get(pr.shepherd_conversation_id!))?.pr_status;
      if (!status) totals.no_status++;
      // The session shows another of its pull requests: that one's own turn fills it.
      else if (String(status.pr_id) !== String(pr._id)) totals.other_pull++;
      else if (String(status.team_id) === String(pr.team_id)) totals.already++;
      else {
        totals.filled++;
        if (!dryRun) await ctx.db.patch(pr.shepherd_conversation_id!, { pr_status: { ...status, team_id: pr.team_id } });
      }
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).prStatusTeamBackfill.run, { dryRun, numItems, auto: true, cursor: page.continueCursor, totals });
    if (page.isDone) console.log(`prStatusTeamBackfill ${dryRun ? "dry run" : "run"}: ${JSON.stringify(totals)}`);
    return { dryRun, ...totals, done: page.isDone, cursor: page.continueCursor };
  },
});
