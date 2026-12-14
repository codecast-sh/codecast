// What a person's priority sessions spend (design doc pl-1202, Cost and
// limits): the cost of each priority's own session and its subagent workers,
// per day in the person's timezone (UTC when none is known), at API list
// price. A day's spend is summed from the turns themselves (messages.usage on
// assistant rows), the one record that says which day a session's tokens
// were spent; a session's lifetime spend is its usage_totals (sessionCost).
// Over the daily cap, a machine wake into a priority session waits for the
// person's next day (pendingMessages.enqueuePendingMessage, releaseCapHeld).
// Leaf, no function definitions.

import type { Doc, Id } from "../_generated/dataModel";
import { normalizeTimezone, zonedDay, type ZonedDay } from "@platform/assistant/zone";
import { turnCost } from "./usageDaily";
import { childConversations, newSessionPrice, priceSession } from "./sessionCost";
import { priorityOfOwnSession } from "./prioritySessionRow";
import type { PrioritySpend } from "@codecast/shared/contracts/priorities";

type Ctx = { db: any };

/** The most a person's priority sessions spend in a day before their wakes wait for the next one. */
export const PRIORITY_SESSION_DAILY_CAP_USD = 20;

/**
 * The most assistant rows one reckoning reads: a mutation reads at most a few
 * MiB. Past it the sum is a floor; the gate stops reading at the cap anyway,
 * which a day of Opus turns reaches well inside it.
 */
const MAX_ROWS = 2000;

/** The person's day containing `now`: their users.timezone when it names a real zone, else UTC. */
export async function personDay(ctx: Ctx, userId: Id<"users">, now: number): Promise<ZonedDay> {
  const zone: string | undefined = (await ctx.db.get(userId))?.timezone;
  return zonedDay(now, zone && normalizeTimezone(zone) === zone ? zone : "UTC");
}

/**
 * One session's spend on its turns in [start, end). One API turn is stored
 * as several rows (its thinking, text and tool calls), each carrying the
 * turn's usage, so rows with the same model and input are one turn, priced
 * once at its largest output.
 */
async function turnsSpend(ctx: Ctx, conv: Doc<"conversations">, start: number, end: number, budget: { rows: number }, stopAt: number): Promise<number> {
  const turns = new Map<string, number>();
  let usd = 0;
  const rows = ctx.db.query("messages").withIndex("by_conversation_role_timestamp", (q: any) =>
    q.eq("conversation_id", conv._id).eq("role", "assistant").gte("timestamp", start).lt("timestamp", end));
  for await (const m of rows) {
    if (budget.rows-- <= 0 || usd >= stopAt) break;
    if (!m.usage) continue;
    const model = m.model ?? conv.model;
    const key = `${model}|${m.usage.input_tokens}|${m.usage.cache_read_input_tokens ?? 0}|${m.usage.cache_creation_input_tokens ?? 0}`;
    const cost = turnCost(model, m.usage);
    const before = turns.get(key) ?? 0;
    if (cost > before) { usd += cost - before; turns.set(key, cost); }
  }
  return usd;
}

/** A priority session and the workers under it that moved since `since` (the rest spent nothing after it). */
async function sessionAndWorkers(ctx: Ctx, sessionId: Id<"conversations">, since: number): Promise<Doc<"conversations">[]> {
  const session: Doc<"conversations"> | null = await ctx.db.get(sessionId);
  if (!session) return [];
  const workers = (await childConversations(ctx, sessionId)).filter((c) => (c.updated_at ?? 0) >= since);
  return [...((session.updated_at ?? 0) >= since ? [session] : []), ...workers];
}

/** What one priority session and its workers spent in `day`, reading until it reaches `stopAt`. */
async function sessionSpendIn(ctx: Ctx, sessionId: Id<"conversations">, day: ZonedDay, budget: { rows: number }, stopAt = Infinity): Promise<number> {
  let usd = 0;
  for (const c of await sessionAndWorkers(ctx, sessionId, day.start)) {
    if (usd >= stopAt) break;
    usd += await turnsSpend(ctx, c, day.start, day.end, budget, stopAt - usd);
  }
  return usd;
}

/** Every priority of the person's that has its own session. */
async function prioritySessionIds(ctx: Ctx, userId: Id<"users">): Promise<Id<"conversations">[]> {
  const rows: Doc<"priorities">[] = await ctx.db.query("priorities").withIndex("by_user_workspace_status", (q: any) => q.eq("user_id", userId)).collect();
  return rows.flatMap((p) => (p.session_id ? [p.session_id] : []));
}

/** What the person's priority sessions spent today, in their day; reading stops once it reaches `stopAt`. */
export async function personPrioritySpendToday(ctx: Ctx, userId: Id<"users">, now: number, stopAt = Infinity): Promise<{ usd: number; day: ZonedDay }> {
  const day = await personDay(ctx, userId, now);
  const budget = { rows: MAX_ROWS };
  let usd = 0;
  for (const id of await prioritySessionIds(ctx, userId)) {
    if (usd >= stopAt) break;
    usd += await sessionSpendIn(ctx, id, day, budget, stopAt - usd);
  }
  return { usd, day };
}

/**
 * Until when a machine wake into `conversation` waits: the end of its owner's
 * day, when it is a priority's own session and the owner's priority sessions
 * spent the cap today. Null delivers it now.
 */
export async function capHoldUntil(ctx: Ctx, conversation: Pick<Doc<"conversations">, "_id"> & Partial<Doc<"conversations">>, now: number): Promise<number | null> {
  const p = await priorityOfOwnSession(ctx, conversation);
  if (!p) return null;
  const { usd, day } = await personPrioritySpendToday(ctx, p.user_id, now, PRIORITY_SESSION_DAILY_CAP_USD);
  return usd >= PRIORITY_SESSION_DAILY_CAP_USD ? day.end : null;
}

/** The spend line `show` gives a priority's owner. */
export async function prioritySpendFor(ctx: Ctx, p: Doc<"priorities">, now: number): Promise<PrioritySpend> {
  const { usd: today, day } = await personPrioritySpendToday(ctx, p.user_id, now);
  let sessionToday = 0;
  const total = newSessionPrice();
  if (p.session_id) {
    sessionToday = await sessionSpendIn(ctx, p.session_id, day, { rows: MAX_ROWS });
    const seen = new Set<string>();
    await priceSession(ctx, await ctx.db.get(p.session_id), seen, total);
    for (const child of await childConversations(ctx, p.session_id)) await priceSession(ctx, child, seen, total);
  }
  return { session_today_usd: sessionToday, session_total_usd: total.usd, today_usd: today, cap_usd: PRIORITY_SESSION_DAILY_CAP_USD };
}
