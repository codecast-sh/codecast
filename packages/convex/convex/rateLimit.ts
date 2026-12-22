import { MutationCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";

const WINDOW_MS = 60 * 1000;
const WRITE_LIMIT = 500; // Temporarily increased for bulk import
export const MESSAGE_LIMIT = 3000; // Temporarily increased for bulk import

export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

// Every call reads and writes its counter, so one counter per (user, endpoint)
// serializes all of a user's concurrent calls: a daemon creating conversations
// in parallel failed createConversation on OCC against that one row hundreds of
// times an hour. A high limit is split across shards, each call counting
// against one picked at random with its share of the limit, so parallel calls
// mostly touch different rows. A low limit keeps one row and stays exact.
const CALLS_PER_SHARD = 64;
const MAX_SHARDS = 8;
// Counters that stay one row at any limit: their calls come one at a time from
// one person, so the row is never contended, and a cut that falls at a random
// count between a shard's share and the whole limit is worse than a retry.
const SINGLE_COUNTER = new Set(["readAloud.chunk"]);

export function rateLimitShards(limit: number, endpoint?: string): number {
  if (endpoint && SINGLE_COUNTER.has(endpoint)) return 1;
  return Math.max(1, Math.min(MAX_SHARDS, Math.floor(limit / CALLS_PER_SHARD)));
}

// Shard 0 keeps the bare endpoint name, so rows written before sharding stay in use.
export function rateLimitShardKey(endpoint: string, shard: number): string {
  return shard === 0 ? endpoint : `${endpoint}#${shard}`;
}

export async function checkRateLimit(
  ctx: MutationCtx,
  userId: Id<"users">,
  endpoint: string,
  limit: number = WRITE_LIMIT,
  count: number = 1,
  windowMs: number = WINDOW_MS,
  now: number = Date.now()
): Promise<void> {
  const windowStart = now - windowMs;
  const shards = rateLimitShards(limit, endpoint);
  const shard = shards === 1 ? 0 : Math.floor(Math.random() * shards);
  const key = rateLimitShardKey(endpoint, shard);
  const shardLimit = Math.ceil(limit / shards);

  const existing = await ctx.db
    .query("rate_limits")
    .withIndex("by_user_endpoint", (q) =>
      q.eq("user_id", userId).eq("endpoint", key)
    )
    .first();

  if (!existing) {
    await ctx.db.insert("rate_limits", {
      user_id: userId,
      endpoint: key,
      window_start: now,
      request_count: count,
    });
    return;
  }

  if (existing.window_start < windowStart) {
    await ctx.db.patch(existing._id, {
      window_start: now,
      request_count: count,
    });
    return;
  }

  if (existing.request_count + count - 1 >= shardLimit) {
    const secondsRemaining = Math.ceil((existing.window_start + windowMs - now) / 1000);
    throw new RateLimitError(
      `Rate limit exceeded. Please wait ${secondsRemaining} seconds before retrying.`
    );
  }

  await ctx.db.patch(existing._id, {
    request_count: existing.request_count + count,
  });
}

/** Give back one count taken at `takenAt`, for work that turned out to cost
 *  nothing. A window opened since never held it. Only for a limit low enough
 *  to keep one counter row (rateLimitShards). */
export async function refundRateLimit(ctx: MutationCtx, userId: Id<"users">, endpoint: string, takenAt: number): Promise<void> {
  const row = await ctx.db
    .query("rate_limits")
    .withIndex("by_user_endpoint", (q) => q.eq("user_id", userId).eq("endpoint", endpoint))
    .first();
  if (!row || row.window_start > takenAt || row.request_count <= 0) return;
  await ctx.db.patch(row._id, { request_count: row.request_count - 1 });
}
