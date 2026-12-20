import { internalMutation } from "./functions";
import { v } from "convex/values";
import { rateLimitShardKey } from "./rateLimit";

// Fixed-window counters keyed by an arbitrary string. It began as the IP-keyed
// limiter for UNAUTHENTICATED endpoints (the table is still `ip_rate_limits`):
// the per-user limiter (rateLimit.ts / checkRateLimit) cannot cover routes with
// no authenticated user, and every HTTP route is internet-reachable. Today the
// keys are whatever the caller builds: endpoint + client IP for HTTP routes
// (lib/httpRateLimit.ts), an artifact id for view and comment budgets, a user
// id for invite emails, work-email codes and side answers.
//
// One row per key by default. A key that many independent requests share (one
// ingest source posted to by every browser running its SDK, one public repo)
// takes `shards`: its budget is split across that many rows, and each bump
// reads and writes one row chosen at random, so concurrent bumps of the key
// commit side by side instead of retrying against one document. Only a bump
// whose row is spent reads the other rows to use their room, so the key still
// grants exactly `max` per window. A key is DENIED only once it exceeds `max`
// within its window; the HTTP wrapper fails open on the limiter's own error.
// Rows are pruned hourly (pruneIpRateLimits, see crons.ts). A query cannot
// write a counter, so a read that must refuse uses windowSpent.

/**
 * The fixed-window counter itself, callable from any mutation with db access.
 * Keys are arbitrary strings — IP-derived for unauthenticated endpoints, or
 * user-id-derived for authenticated abuse guards (e.g. invite emails).
 */
export async function bumpWindow(
  db: any,
  key: string,
  max: number,
  windowMs: number,
  shards = 1,
): Promise<{ ok: boolean; retry_after_ms?: number }> {
  const { granted, retry_after_ms } = await takeFromWindow(db, key, max, windowMs, 1, shards);
  return granted ? { ok: true } : { ok: false, retry_after_ms };
}

/** Shard `i`'s share of `max`: the shares differ by at most one and sum to `max`. */
function shardCap(max: number, shards: number, i: number): number {
  return Math.floor(max / shards) + (i < max % shards ? 1 : 0);
}

/**
 * Up to `n` units from one row's window, holding at most `cap`: how many it
 * granted, and when the row has room again if that was short of `n`.
 */
async function takeFromRow(
  db: any,
  key: string,
  cap: number,
  windowMs: number,
  n: number,
  now: number,
): Promise<{ granted: number; retry_after_ms?: number }> {
  const existing = await db
    .query("ip_rate_limits")
    .withIndex("by_key", (q: any) => q.eq("key", key))
    .first();

  // New key, or the previous window fully elapsed → start a fresh window.
  if (!existing || now - existing.window_start >= windowMs) {
    const granted = Math.min(n, cap);
    if (granted) {
      if (existing) {
        await db.patch(existing._id, { count: granted, window_start: now });
      } else {
        await db.insert("ip_rate_limits", { key, count: granted, window_start: now });
      }
    }
    return granted < n ? { granted, retry_after_ms: windowMs } : { granted };
  }

  const granted = Math.max(0, Math.min(n, cap - existing.count));
  if (granted) await db.patch(existing._id, { count: existing.count + granted });
  return granted < n ? { granted, retry_after_ms: windowMs - (now - existing.window_start) } : { granted };
}

/**
 * Up to `n` units from the key's window in one write: how many it granted
 * (0 to n). For a mutation that spends many units of one budget at once (the
 * new groups a batch opens), where bumping one at a time would rewrite the
 * counter row once per unit. `shards` splits the key across rows (see the
 * header); a sharded take touches one row until that row is spent.
 */
export async function takeFromWindow(
  db: any,
  key: string,
  max: number,
  windowMs: number,
  n: number,
  shards = 1,
): Promise<{ granted: number; retry_after_ms?: number }> {
  if (n <= 0) return { granted: 0 };
  const now = Date.now();
  const count = Math.max(1, Math.min(Math.floor(shards), max));
  if (count === 1) return await takeFromRow(db, key, max, windowMs, n, now);

  const first = Math.floor(Math.random() * count);
  const taken = await takeFromRow(db, rateLimitShardKey(key, first), shardCap(max, count, first), windowMs, n, now);
  if (taken.granted === n) return taken;

  // That row is spent: take the rest from the others' room, so the key refuses
  // only once all of it is spent. Reached only near the limit.
  let granted = taken.granted;
  let retry = taken.retry_after_ms ?? windowMs;
  for (let i = 0; i < count && granted < n; i++) {
    if (i === first) continue;
    const more = await takeFromRow(db, rateLimitShardKey(key, i), shardCap(max, count, i), windowMs, n - granted, now);
    granted += more.granted;
    if (more.retry_after_ms !== undefined) retry = Math.min(retry, more.retry_after_ms);
  }
  return granted < n ? { granted, retry_after_ms: retry } : { granted };
}

export type WindowTake = { key: string; n: number; max: number; window_ms: number };

/** All windows admit `n`, or none changes. One mutation makes the check and its writes atomic. */
export async function takeFromWindows(db: any, takes: WindowTake[]): Promise<{ ok: boolean; retry_after_ms?: number }> {
  const now = Date.now();
  const states = [];
  for (const take of takes) {
    const existing = await db.query("ip_rate_limits").withIndex("by_key", (q: any) => q.eq("key", take.key)).first();
    const active = existing && now - existing.window_start < take.window_ms;
    states.push({ take, existing, active, count: active ? existing.count : 0 });
  }
  let denied = false;
  let retry_after_ms = 0;
  for (const state of states) {
    if (state.count + state.take.n > state.take.max) {
      denied = true;
      retry_after_ms = Math.max(retry_after_ms, state.active ? state.take.window_ms - (now - state.existing.window_start) : state.take.window_ms);
    }
  }
  if (denied) return { ok: false, retry_after_ms };

  for (const state of states) {
    const { take, existing, active, count } = state;
    if (existing) {
      await db.patch(existing._id, { count: count + take.n, ...(active ? {} : { window_start: now }) });
    } else {
      await db.insert("ip_rate_limits", { key: take.key, count: take.n, window_start: now });
    }
  }
  return { ok: true };
}

/**
 * Whether the key's window is spent, without spending from it: the wait until
 * it has room, or null while it does. For a read that must refuse a caller
 * before doing the work the window counts (a query cannot write the counter).
 */
export async function windowSpent(db: any, key: string, max: number, windowMs: number): Promise<number | null> {
  const now = Date.now();
  const existing = await db
    .query("ip_rate_limits")
    .withIndex("by_key", (q: any) => q.eq("key", key))
    .first();
  if (!existing || now - existing.window_start >= windowMs || existing.count < max) return null;
  return windowMs - (now - existing.window_start);
}

export const bump = internalMutation({
  args: { key: v.string(), max: v.number(), window_ms: v.number(), shards: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ ok: boolean; retry_after_ms?: number }> =>
    bumpWindow(ctx.db, args.key, args.max, args.window_ms, args.shards),
});

/** Up to `n` units of a key's window in one write (takeFromWindow), for a route that spends a batch at once. */
export const take = internalMutation({
  args: { key: v.string(), n: v.number(), max: v.number(), window_ms: v.number() },
  handler: async (ctx, args): Promise<{ granted: number; retry_after_ms?: number }> =>
    takeFromWindow(ctx.db, args.key, args.max, args.window_ms, args.n),
});

/** Several related budgets admitted together, so a refusal commits no earlier spend. */
export const takeMany = internalMutation({
  args: {
    takes: v.array(v.object({ key: v.string(), n: v.number(), max: v.number(), window_ms: v.number() })),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; retry_after_ms?: number }> => takeFromWindows(ctx.db, args.takes),
});

// Drop windows older than 1h (covers any window we use). Bounded single scan —
// the table holds one row per recently-active key.
export const pruneIpRateLimits = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - 60 * 60 * 1000;
    const rows = await ctx.db.query("ip_rate_limits").take(5000);
    let deleted = 0;
    for (const r of rows) {
      if (r.window_start < cutoff) {
        await ctx.db.delete(r._id);
        deleted++;
      }
    }
    return { deleted, scanned: rows.length };
  },
});
