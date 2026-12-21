// One-time backfill: a priority's own session began titled "pri-N <title>".
// It now carries the priority's current title alone (lib/prioritySessionTitle),
// which also catches up a session whose priority was renamed since. A session
// someone renamed (its title no longer starts with the priority's `pri-N`)
// keeps its title. A second run changes nothing.
// Run it after deploy.sh:
//   packages/convex/run.sh prioritySessionTitleBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh prioritySessionTitleBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the table page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { prioritySessionTitle } from "./lib/prioritySessionTitle";

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 100;
    const page = await ctx.db.query("priorities").paginate({ cursor: args.cursor ?? null, numItems });
    const counts = { retitled: 0, kept: 0, priorities: page.page.length };
    const examples: Array<{ from: string; to: string }> = [];
    for (const p of page.page) {
      if (!p.session_id) continue;
      const conv = await ctx.db.get(p.session_id);
      if (!conv) continue;
      const to = prioritySessionTitle(p.title);
      if (!conv.title?.startsWith(`${p.short_id} `) || conv.title === to) { counts.kept++; continue; }
      counts.retitled++;
      if (examples.length < 5) examples.push({ from: conv.title, to });
      if (!dryRun) await ctx.db.patch(conv._id, { title: to });
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).prioritySessionTitleBackfill.run, { dryRun, numItems, auto: true, cursor: page.continueCursor });
    return { dryRun, ...counts, examples, done: page.isDone, cursor: page.continueCursor };
  },
});
