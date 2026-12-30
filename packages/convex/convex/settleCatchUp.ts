// Judges the settled sessions the live check missed. The settle classifier runs
// once, off the daemon's status change; a session whose process stopped, was put
// to sleep or never reported a status, and one whose model call failed, got no
// verdict and sat in Needs You with nothing saying why. Each session is looked
// at again as it reaches each of these ages of quiet, so a failing one costs a
// few calls and never one per run. A judged session is refused as current.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { placedNeedsInput, settleCheckRefusal } from "./idleSummary";
import { skipsOptionalWork } from "./lib/optionalWork";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a session has been quiet at each look. The first is past the live check and its model call. */
export const CATCH_UP_AGES = [10 * MINUTE, 6 * HOUR, 24 * HOUR, 72 * HOUR, 7 * 24 * HOUR];
/** One look's span: the cron's step and some overlap, for a run that starts late. */
export const CATCH_UP_SPAN = 20 * MINUTE;
const USERS_PER_PAGE = 50;
const ROWS_PER_LOOK = 25;
const STAGGER_MS = 1_000;

export const run = internalMutation({
  args: { cursor: v.optional(v.string()), now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ scheduled: number }> => {
    if (await skipsOptionalWork(ctx)) return { scheduled: 0 };
    const now = args.now ?? Date.now();
    const users = await ctx.db.query("users").paginate({ cursor: args.cursor ?? null, numItems: USERS_PER_PAGE });
    let scheduled = 0;
    for (const user of users.page) {
      for (const age of CATCH_UP_AGES) {
        const rows: Doc<"conversations">[] = await ctx.db.query("conversations")
          .withIndex("by_user_updated", (q) => q.eq("user_id", user._id).gte("updated_at", now - age - CATCH_UP_SPAN).lt("updated_at", now - age))
          .take(ROWS_PER_LOOK);
        for (const conv of rows) {
          if (await settleCheckRefusal(ctx, conv, { catch_up: true })) continue;
          if (!(await placedNeedsInput(ctx, conv))) continue;
          // Hours later the wait is old news: say what it is, and ring nobody.
          await ctx.scheduler.runAfter(scheduled++ * STAGGER_MS, internal.idleSummary.generateIdleSummary, { conversation_id: conv._id, ...(age > HOUR ? { silent: true } : {}) });
        }
      }
    }
    if (!users.isDone) await ctx.scheduler.runAfter(0, internal.settleCatchUp.run, { cursor: users.continueCursor, now });
    return { scheduled };
  },
});
