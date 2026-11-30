// One-time backfill of the per-session send counts (session_send_daily) from
// the send log (user_sends), for the BACKFILL_DAYS the priority strip can show.
// Live sends are counted from the deploy on (logUserSend); this fills in the
// days before it. Each person's days are set to what their sends say, newest
// first, so a second run writes nothing and a send arriving meanwhile is
// counted once. A run reads at most SEND_BUDGET sends and goes on from the day
// it stopped at in the next; a day with more is skipped and counted.
// Run it after deploy.sh:
//   packages/convex/run.sh sessionSendBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh sessionSendBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the users table page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { DAY_SENDS_READ, rebuildSessionSendDay, sessionSendDayStart } from "./lib/sessionSendDaily";

/** The days back a backfill fills: the longest priority history (MAX_HISTORY_DAYS), and one more for time zones. */
export const BACKFILL_DAYS = 31;
/** The sends one run reads before it hands on: a day reads what is left of it, and a day that does not fit waits for the next run's. */
const SEND_BUDGET = DAY_SENDS_READ;
const DAY = 86_400_000;

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    auto: v.optional(v.boolean()),
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.optional(v.number()),
    /** Where the last run stopped inside the page's first person: the next day to rebuild. */
    resume: v.optional(v.object({ user_id: v.id("users"), day_start: v.number() })),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 20;
    const cursor = args.cursor ?? null;
    const today = sessionSendDayStart(Date.now());
    const oldest = today - BACKFILL_DAYS * DAY;
    const page = await ctx.db.query("users").paginate({ cursor, numItems });
    const again = (rest: Record<string, unknown>) => ctx.scheduler.runAfter(0, (internal as any).sessionSendBackfill.run, { dryRun, numItems, auto: true, ...rest });
    let resume = args.resume && page.page.some((u) => String(u._id) === String(args.resume!.user_id)) ? args.resume : undefined;
    const counts = { people: 0, days: 0, sends_read: 0, rows_changed: 0, days_skipped: 0 };
    let budget = SEND_BUDGET;
    for (const user of page.page) {
      if (resume && String(user._id) !== String(resume.user_id)) continue;
      let day = resume?.day_start ?? today;
      resume = undefined;
      counts.people++;
      for (; day >= oldest; day -= DAY) {
        const r = budget > 0 ? await rebuildSessionSendDay(ctx, user._id, day, !dryRun, budget) : { read: 0, changed: 0, skipped: true };
        // Too big for what is left: the next run starts at this day with the whole budget.
        if (r.skipped && budget < SEND_BUDGET) {
          const at = { user_id: user._id, day_start: day };
          if (args.auto) await again({ cursor, resume: at });
          return { dryRun, ...counts, done: false, cursor, resume: at };
        }
        budget -= r.read;
        counts.days++;
        counts.sends_read += r.read;
        counts.rows_changed += r.changed;
        if (r.skipped) counts.days_skipped++;
      }
    }
    if (args.auto && !page.isDone) await again({ cursor: page.continueCursor });
    return { dryRun, ...counts, done: page.isDone, cursor: page.continueCursor };
  },
});
