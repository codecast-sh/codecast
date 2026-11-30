// One-time backfill for ct-103717: fix work (lib/priorityFixSessions) the pass
// or the classifier placed on a priority before they stopped reading it lets
// go of that priority, as it would have gone to unassigned. A session the
// person placed, or a known link mapped, stays. Each priority it touched is
// counted again from the index (priorityPassSessions sessionMover). A second
// run moves nothing. A run reads at most SESSION_BUDGET sessions and goes on
// from where it stopped in the next.
// Run it after deploy.sh:
//   packages/convex/run.sh priorityFixSessionBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh priorityFixSessionBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the table page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { notMaterial } from "./lib/priorityFixSessions";
import { sessionMover } from "./priorityPassSessions";

/** The most sessions one run reads. */
export const SESSION_BUDGET = 1000;
const SESSION_PAGE = 200;
/** The most sessions one run releases: each release's patch hooks read the session's owners and log, and 600 in one run passed Convex's 4096 reads. */
export const RELEASE_BUDGET = 100;

/** Placed by the pass or the classifier: theirs to undo. */
const machinePlaced = (conv: Doc<"conversations">) => !conv.priority_set_by || conv.priority_set_by === "pass" || conv.priority_set_by === "classifier";

const resumeArg = v.object({ priority_id: v.id("priorities"), after: v.number() });

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()), resume: v.optional(resumeArg) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 25;
    const cursor = args.cursor ?? null;
    const page = await ctx.db.query("priorities").paginate({ cursor, numItems });
    const again = (rest: Record<string, unknown>) => ctx.scheduler.runAfter(0, (internal as any).priorityFixSessionBackfill.run, { dryRun, numItems, auto: true, ...rest });
    const excluded = notMaterial(ctx);
    const { move, recount } = sessionMover(ctx);
    // A run that stopped inside a priority starts again at it, from the session it stopped at.
    let resume = args.resume && page.page.some((p) => String(p._id) === String(args.resume!.priority_id)) ? args.resume : undefined;
    const counts = { released: 0, kept_person: 0, sessions_read: 0, priorities: 0 };
    const finish = async (out: Record<string, unknown>) => {
      if (!dryRun) await recount();
      return { dryRun, ...counts, ...out };
    };
    let budget = SESSION_BUDGET;
    for (const listed of page.page) {
      if (resume && String(listed._id) !== String(resume.priority_id)) continue;
      let after = resume?.after ?? 0;
      resume = undefined;
      for (;;) {
        if (budget < SESSION_PAGE) {
          const at = { priority_id: listed._id as Id<"priorities">, after };
          if (args.auto) await again({ cursor, resume: at });
          return finish({ done: false, cursor, resume: at });
        }
        const sessions: Doc<"conversations">[] = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", listed._id).gt("_creationTime", after)).take(SESSION_PAGE);
        budget -= sessions.length;
        counts.sessions_read += sessions.length;
        for (const conv of sessions) {
          // A station that is not fix work keeps its place: it can carry a milestone's evidence.
          if ((await excluded(conv)) !== "fix") continue;
          if (!machinePlaced(conv)) { counts.kept_person++; continue; }
          if (!dryRun && counts.released >= RELEASE_BUDGET) {
            const at = { priority_id: listed._id as Id<"priorities">, after: conv._creationTime - 1 };
            if (args.auto) await again({ cursor, resume: at });
            return finish({ done: false, cursor, resume: at });
          }
          counts.released++;
          if (!dryRun) await move(conv, undefined, undefined);
        }
        if (sessions.length < SESSION_PAGE) break;
        after = sessions[sessions.length - 1]._creationTime;
      }
      counts.priorities++;
    }
    if (args.auto && !page.isDone) await again({ cursor: page.continueCursor });
    return finish({ done: page.isDone, cursor: page.continueCursor });
  },
});
