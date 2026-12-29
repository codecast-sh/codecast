// One-time backfill for ct-119029: the team of the pull request on every session's pr_status written before the field
// held it (lib/access). Until then such a line shows to the session's own person alone. It walks the pull
// requests that have a session and touches nothing else on the session. A second run changes nothing. Run it after the
// deploy, dry run first (the last page's log has the totals). A real run names `max`, the count the dry run gave: past
// it nothing more is changed and no further page is scheduled.
//   prStatusTeamBackfill:run {"auto":true}
//   prStatusTeamBackfill:run {"dryRun":false,"auto":true,"max":N}
// To undo it, name the moment this change went live (ms). A line written before then got its team from here alone, since
// the pass leaves its `at` as it was, and loses it again; one written since keeps it. The same dry run and `max` apply.
//   prStatusTeamBackfill:run {"undoBefore":T,"auto":true}
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";

const ZERO = { filled: 0, cleared: 0, already: 0, other_pull: 0, no_status: 0 };

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()),
    max: v.optional(v.number()), undoBefore: v.optional(v.number()),
    totals: v.optional(v.object({ filled: v.number(), cleared: v.number(), already: v.number(), other_pull: v.number(), no_status: v.number() })),
  },
  handler: async (ctx, args) => {
    const { max, undoBefore } = args;
    const dryRun = args.dryRun ?? true;
    if (!dryRun && max === undefined) throw new Error("A real run names max, the count its dry run gave");
    const numItems = args.numItems ?? 50;
    const totals = { ...(args.totals ?? ZERO) };
    const page = await ctx.db.query("pull_requests").withIndex("by_shepherd_conversation", (q) => q.gt("shepherd_conversation_id", undefined)).paginate({ cursor: args.cursor ?? null, numItems });
    let stopped = false;
    for (const pr of page.page) {
      const status = (await ctx.db.get(pr.shepherd_conversation_id!))?.pr_status;
      const settled = undoBefore === undefined ? String(status?.team_id) === String(pr.team_id) : !status?.team_id || status.at >= undoBefore;
      if (!status) totals.no_status++;
      // The session shows another of its pull requests: that one's own turn sees to it.
      else if (String(status.pr_id) !== String(pr._id)) totals.other_pull++;
      else if (settled) totals.already++;
      else if (!dryRun && totals.filled + totals.cleared >= max!) {
        stopped = true;
        break;
      } else {
        totals[undoBefore === undefined ? "filled" : "cleared"]++;
        const { team_id: _team, ...bare } = status;
        // The team here is the pull request's own, on its line. The session's own team and visibility stay as they are.
        const line = undoBefore === undefined ? { ...bare, team_id: pr.team_id } : bare;
        if (!dryRun) await ctx.db.patch(pr.shepherd_conversation_id!, { pr_status: line });
      }
    }
    const done = page.isDone && !stopped;
    if (args.auto && !page.isDone && !stopped) await ctx.scheduler.runAfter(0, (internal as any).prStatusTeamBackfill.run, { dryRun, numItems, auto: true, max, undoBefore, cursor: page.continueCursor, totals });
    if (done || stopped) console.log(`prStatusTeamBackfill ${undoBefore === undefined ? "" : "undo "}${dryRun ? "dry run" : "run"}${stopped ? `, stopped at ${max}` : ""}: ${JSON.stringify(totals)}`);
    return { dryRun, ...totals, done, stopped, cursor: page.continueCursor };
  },
});
