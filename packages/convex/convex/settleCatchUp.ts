// Judges the settled sessions the live check missed. The settle classifier runs
// once, off the daemon's status change; a session whose process stopped, was put
// to sleep or never reported a status, and one whose model call failed, got no
// verdict and sat in Needs You with nothing saying why. Each session is looked
// at again as it reaches each of these ages of quiet, so a failing one costs a
// few calls and never one per run. A judged session is refused as current.
// From ROLE_ANSWER_MS on, an ask its role still holds is offered to its people
// too: the job booked when the role was told may be missing, or may have found
// the session in the middle of a turn. None is booked for a session with a
// card open to someone (lib/roleRouteUp), whatever else its pin asks.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { waitReachedPeople } from "@codecast/shared/contracts";
import { missedSettleCheck, revisionOf } from "./idleSummary";
import { skipsOptionalWork } from "./lib/optionalWork";
import { restampParkedWake } from "./lib/parkedWake";
import { ROLE_ANSWER_MS } from "./lib/roleRouteUp";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a session has been quiet at each look. The first is past the live check and its model call. */
export const CATCH_UP_AGES = [10 * MINUTE, ROLE_ANSWER_MS, 6 * HOUR, 24 * HOUR, 72 * HOUR, 7 * 24 * HOUR];
/** One look's span: the cron's step and some overlap, for a run that starts late. */
export const CATCH_UP_SPAN = 20 * MINUTE;
const USERS_PER_PAGE = 50;
const ROWS_PER_PAGE = 25;
const STAGGER_MS = 1_000;

type Look = { user_id: Id<"users">; age: number; now: number };
const windowOf = (ctx: MutationCtx, { user_id, age, now }: Look) => ctx.db.query("conversations")
  .withIndex("by_user_updated", (q) => q.eq("user_id", user_id).gte("updated_at", now - age - CATCH_UP_SPAN).lt("updated_at", now - age));

/** Book a check for each of these sessions that waits with no word on what for. Returns how many it booked. */
async function judge(ctx: MutationCtx, rows: Doc<"conversations">[], age: number, booked: number): Promise<number> {
  let n = 0;
  for (const row of rows) {
    // A wake stamped under an older rule holds until something it rests on is
    // written again, which for a long sleep is never (jx7975r). Nor is a wake
    // seen that stood before its rule did, so a session that says it waits is
    // read too (jx7ehwv7, over its own card).
    const waits = row.thread_state_status === "dormant" || row.settle_verdict === "machine_wait";
    const stamped = waits || (!!row.parked_wake_kind && row.parked_wake_kind !== "none");
    if (stamped) await restampParkedWake(ctx, row._id);
    const conv = (stamped && (await ctx.db.get(row._id))) || row;
    const episode = conv.hand_wake_notified_key;
    const asks = !!episode || conv.thread_state_status === "blocked" || conv.settle_verdict === "needs_input";
    if (asks && age >= ROLE_ANSWER_MS && !waitReachedPeople(conv)) await ctx.scheduler.runAfter(0, internal.notifications.raiseHeldAsk, { conversation_id: conv._id, episode, once: true });
    if (await missedSettleCheck(ctx, conv)) continue;
    // Hours later the wait is old news: say what it is, and ring nobody.
    await ctx.scheduler.runAfter((booked + n++) * STAGGER_MS, internal.idleSummary.generateIdleSummary, { conversation_id: conv._id, revision: revisionOf(conv), ...(age > HOUR ? { silent: true } : {}) });
  }
  return n;
}

export const run = internalMutation({
  args: { cursor: v.optional(v.string()), now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ scheduled: number }> => {
    if (await skipsOptionalWork(ctx)) return { scheduled: 0 };
    const now = args.now ?? Date.now();
    const users = await ctx.db.query("users").paginate({ cursor: args.cursor ?? null, numItems: USERS_PER_PAGE });
    let scheduled = 0;
    for (const user of users.page) {
      for (const age of CATCH_UP_AGES) {
        const look = { user_id: user._id, age, now };
        const rows = await windowOf(ctx, look).take(ROWS_PER_PAGE + 1);
        // More than one page is read to its end by a run of its own.
        if (rows.length > ROWS_PER_PAGE) await ctx.scheduler.runAfter(0, internal.settleCatchUp.page, look);
        else scheduled += await judge(ctx, rows, age, scheduled);
      }
    }
    if (!users.isDone) await ctx.scheduler.runAfter(0, internal.settleCatchUp.run, { cursor: users.continueCursor, now });
    return { scheduled };
  },
});

/** One page of a window that holds more sessions than one page, then the next. */
export const page = internalMutation({
  args: { user_id: v.id("users"), age: v.number(), now: v.number(), cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor, ...look }): Promise<{ scheduled: number }> => {
    if (await skipsOptionalWork(ctx)) return { scheduled: 0 };
    const rows = await windowOf(ctx, look).paginate({ cursor: cursor ?? null, numItems: ROWS_PER_PAGE });
    const scheduled = await judge(ctx, rows.page, look.age, 0);
    // The next page starts once this one's checks are out, so a long window is not a burst of model calls.
    if (!rows.isDone) await ctx.scheduler.runAfter(scheduled * STAGGER_MS, internal.settleCatchUp.page, { ...look, cursor: rows.continueCursor });
    return { scheduled };
  },
});
