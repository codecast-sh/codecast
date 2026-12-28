// One-time backfill (ct-112911): a priority's own session was born stashed and
// hidden, and its person stashed others by hand from the Priorities pane. A
// priority session now files by its own pins (dormant under Sleeping, blocked
// in Needs You), so every stash on one comes off: the session's own stamp and
// its owner's triage row on a team-owned session. A close (isClosedRow) stays,
// as does a killed or ended session. A second run changes nothing.
// Run it after deploy.sh:
//   packages/convex/run.sh prioritySessionUnstash:run '{}'                              (dry run, one page)
//   packages/convex/run.sh prioritySessionUnstash:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the table page by page.

import { v } from "convex/values";
import { isClosedRow } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { sessionDead } from "./lib/prioritySessionGate";

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 100;
    const page = await ctx.db.query("priorities").paginate({ cursor: args.cursor ?? null, numItems });
    const counts = { unstashed: 0, kept: 0, priorities: page.page.length };
    const sessions: Array<{ priority: string; session: string; title: string; pin: string | null; where: "row" | "triage" }> = [];
    for (const p of page.page) {
      if (!p.session_id) continue;
      const conv = await ctx.db.get(p.session_id);
      if (!conv || sessionDead(conv)) continue;
      const triage = await ctx.db
        .query("session_viewer_triage")
        .withIndex("by_user_conversation", (q) => q.eq("user_id", p.user_id).eq("conversation_id", conv._id))
        .first();
      const stashed = [
        conv.inbox_stashed_at && !isClosedRow(conv) ? { where: "row" as const, id: conv._id } : null,
        triage?.inbox_stashed_at && !isClosedRow(triage) ? { where: "triage" as const, id: triage._id } : null,
      ].filter((s) => s !== null);
      if (!stashed.length) { counts.kept++; continue; }
      counts.unstashed++;
      for (const s of stashed) {
        sessions.push({ priority: p.short_id, session: conv.short_id ?? String(conv._id), title: conv.title ?? "", pin: conv.thread_state_status ?? null, where: s.where });
        if (!dryRun) await ctx.db.patch(s.id, { inbox_stashed_at: undefined, inbox_stash_hidden: undefined, ...(s.where === "triage" ? { updated_at: Date.now() } : {}) });
      }
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).prioritySessionUnstash.run, { dryRun, numItems, auto: true, cursor: page.continueCursor });
    return { dryRun, ...counts, sessions, done: page.isDone, cursor: page.continueCursor };
  },
});
