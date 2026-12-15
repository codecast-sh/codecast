// What a person's priority sessions spend (design doc pl-1202, Cost and
// limits): the cost of each priority's own session and every session nested
// under it, per day in the person's timezone (UTC when none is known), at API
// list price. A day's spend is a running count: usage folding
// (lib/usageDaily.foldUsage) adds a priority session's spend, by hour, to
// priority_spend_hours on the person's user_usage_daily rows, so reading it is
// one or two rows, never the transcript. It lags turns by the fold's delay.
// A session's lifetime spend is its usage_totals (sessionCost).
// Over the daily cap, a machine wake into a priority session waits for the
// person's next day (prioritySpendHold holdOnSpendCap, releaseCapHeld).
// Leaf, no function definitions.

import type { Doc, Id } from "../_generated/dataModel";
import { normalizeTimezone, zonedDay, type ZonedDay } from "@platform/assistant/zone";
import { dayStartUtc } from "./userSend";
import { childConversations, newSessionPrice, priceSession } from "./sessionCost";
import { priorityOfOwnSession } from "./prioritySessionRow";
import type { PrioritySpend } from "@codecast/shared/contracts/priorities";

type Ctx = { db: any };

const HOUR = 3_600_000;

/** The most a person's priority sessions spend in a day before their wakes wait for the next one. */
export const PRIORITY_SESSION_DAILY_CAP_USD = 20;

/** The person's day containing `now`: their users.timezone when it names a real zone, else UTC. */
export async function personDay(ctx: Ctx, userId: Id<"users">, now: number): Promise<ZonedDay> {
  const zone: string | undefined = (await ctx.db.get(userId))?.timezone;
  return zonedDay(now, zone && normalizeTimezone(zone) === zone ? zone : "UTC");
}

/**
 * What the person's priority sessions spent today, in their day. The counts
 * are per UTC hour, so their day is the UTC days it touches (every team's row
 * of each), and an hour belongs to the day holding its midpoint, so a
 * half-hour zone counts each hour once.
 */
export async function personPrioritySpendToday(ctx: Ctx, userId: Id<"users">, now: number): Promise<{ usd: number; day: ZonedDay }> {
  const day = await personDay(ctx, userId, now);
  const rows: Doc<"user_usage_daily">[] = await ctx.db.query("user_usage_daily")
    .withIndex("by_user_day", (q: any) => q.eq("user_id", userId).gte("day_start", dayStartUtc(day.start)).lte("day_start", dayStartUtc(day.end - 1)))
    .collect();
  let usd = 0;
  for (const r of rows) {
    (r.priority_spend_hours ?? []).forEach((v, h) => {
      const mid = r.day_start + h * HOUR + HOUR / 2;
      if (mid >= day.start && mid < day.end) usd += v;
    });
  }
  return { usd, day };
}

/** The end of the person's day when their priority sessions spent the cap today, else null. */
export async function ownerCapHoldUntil(ctx: Ctx, userId: Id<"users">, now: number): Promise<number | null> {
  const { usd, day } = await personPrioritySpendToday(ctx, userId, now);
  return usd >= PRIORITY_SESSION_DAILY_CAP_USD ? day.end : null;
}

/**
 * Until when a machine wake into `conversation` waits: the end of its owner's
 * day, when it is a priority's own session and the owner's priority sessions
 * spent the cap today. Null delivers it now.
 */
export async function capHoldUntil(ctx: Ctx, conversation: Pick<Doc<"conversations">, "_id"> & Partial<Doc<"conversations">>, now: number): Promise<number | null> {
  const p = await priorityOfOwnSession(ctx, conversation);
  return p ? ownerCapHoldUntil(ctx, p.user_id, now) : null;
}

/** The spend line `show` gives a priority's owner: its session's lifetime, and all their priority sessions today. */
export async function prioritySpendFor(ctx: Ctx, p: Doc<"priorities">, now: number): Promise<PrioritySpend> {
  const { usd: today } = await personPrioritySpendToday(ctx, p.user_id, now);
  const total = newSessionPrice();
  if (p.session_id) {
    const seen = new Set<string>();
    await priceSession(ctx, await ctx.db.get(p.session_id), seen, total);
    for (const child of await childConversations(ctx, p.session_id)) await priceSession(ctx, child, seen, total);
  }
  return { session_total_usd: total.usd, today_usd: today, cap_usd: PRIORITY_SESSION_DAILY_CAP_USD };
}
