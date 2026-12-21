// Typed sends per person, per session, per UTC day, in quarter-hour slots
// (session_send_daily): what the priority strip reads instead of every send.
// A row counts exactly the user_sends rows of its person, session and day that
// are not an option pick, so it is written beside each one (logUserSend) and
// rebuilt from them (rebuildSessionSendDay). Quarter hours keep a local day
// exact for every UTC offset.
import type { Doc, Id } from "../_generated/dataModel";

const DAY = 86_400_000;
export const QUARTER_MS = 15 * 60_000;
export const QUARTERS_A_DAY = DAY / QUARTER_MS;
/** The most of one person's sends on one day a rebuild reads, inside Convex's 4,096-document cap; a day with more is left as it is. */
export const DAY_SENDS_READ = 3_500;

type Ctx = { db: any };
type Send = { user_id: Id<"users">; conversation_id: Id<"conversations">; timestamp: number };

export const sessionSendDayStart = (ts: number) => Math.floor(ts / DAY) * DAY;
const quarterOf = (ts: number, day: number) => Math.min(QUARTERS_A_DAY - 1, Math.max(0, Math.floor((ts - day) / QUARTER_MS)));

/** Count one typed send into its row. */
export async function countSessionSend(ctx: Ctx, send: Send): Promise<void> {
  const day_start = sessionSendDayStart(send.timestamp);
  const at = quarterOf(send.timestamp, day_start);
  const row: Doc<"session_send_daily"> | null = await ctx.db
    .query("session_send_daily")
    .withIndex("by_conversation_user_day", (q: any) => q.eq("conversation_id", send.conversation_id).eq("user_id", send.user_id).eq("day_start", day_start))
    .first();
  if (!row) {
    const quarters = new Array(QUARTERS_A_DAY).fill(0);
    quarters[at] = 1;
    await ctx.db.insert("session_send_daily", { user_id: send.user_id, conversation_id: send.conversation_id, day_start, quarters, total: 1, last_at: send.timestamp });
    return;
  }
  const quarters = [...row.quarters];
  quarters[at] = (quarters[at] ?? 0) + 1;
  await ctx.db.patch(row._id, { quarters, total: row.total + 1, last_at: Math.max(row.last_at, send.timestamp) });
}

/**
 * Set one person's rows for one UTC day to what their user_sends say, and
 * remove a row no send backs. Says how many sends it read and how many rows it
 * changed (or would, when `write` is false); a day with more than `most`
 * sends is left as it is (`skipped`). Running it again changes nothing.
 */
export async function rebuildSessionSendDay(ctx: Ctx, user: Id<"users">, day_start: number, write: boolean, most = DAY_SENDS_READ): Promise<{ read: number; changed: number; skipped: boolean }> {
  const sends: Doc<"user_sends">[] = await ctx.db
    .query("user_sends")
    .withIndex("by_user_timestamp", (q: any) => q.eq("user_id", user).gte("timestamp", day_start).lt("timestamp", day_start + DAY))
    .take(most + 1);
  if (sends.length > most) return { read: sends.length, changed: 0, skipped: true };
  const want = new Map<string, { conversation_id: Id<"conversations">; quarters: number[]; total: number; last_at: number }>();
  for (const s of sends) {
    if (s.decision?.picked) continue;
    const key = String(s.conversation_id);
    if (!want.has(key)) want.set(key, { conversation_id: s.conversation_id, quarters: new Array(QUARTERS_A_DAY).fill(0), total: 0, last_at: 0 });
    const w = want.get(key)!;
    w.quarters[quarterOf(s.timestamp, day_start)]++;
    w.total++;
    w.last_at = Math.max(w.last_at, s.timestamp);
  }
  const have: Doc<"session_send_daily">[] = await ctx.db
    .query("session_send_daily")
    .withIndex("by_user_day", (q: any) => q.eq("user_id", user).eq("day_start", day_start))
    .collect();
  let changed = 0;
  for (const row of have) {
    const w = want.get(String(row.conversation_id));
    want.delete(String(row.conversation_id));
    if (w && w.total === row.total && w.last_at === row.last_at && w.quarters.every((n, i) => n === row.quarters[i])) continue;
    changed++;
    if (!write) continue;
    if (w) await ctx.db.patch(row._id, { quarters: w.quarters, total: w.total, last_at: w.last_at });
    else await ctx.db.delete(row._id);
  }
  for (const w of want.values()) {
    changed++;
    if (write) await ctx.db.insert("session_send_daily", { user_id: user, day_start, ...w });
  }
  return { read: sends.length, changed, skipped: false };
}
