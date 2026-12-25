// Asks the edge to clear the held copies of pages whose access changed
// (lib/heldCopies.ts says when). The edge worker takes many pages in one
// request, and Cloudflare allows few purge requests a minute, so a run takes
// every page that is due. A clear that fails stays on its row with the
// reason and is tried again for as long as any copy can live, then stays a
// week as the record. One that cannot be asked at all (no secret set) is
// recorded and not tried again.
//
// What is failing now: packages/convex/run.sh pageClears:status
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { HELD_BOUND_MS, pageEdgeOrigin } from "./lib/heldCopies";
import type { Id } from "./_generated/dataModel";

/** What one request to the edge takes (MAX_CLEARED in infra/artifact-edge/worker.js). */
const BATCH = 100;
/** A run that died gives its rows back after this. Longer than a request may take. */
const LEASE_MS = 25_000;
const REQUEST_TIMEOUT_MS = 20_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
/** The longest a clear is worth trying: no copy lives past HELD_BOUND_MS. */
const GIVE_UP_MS = HELD_BOUND_MS + 30_000;
const RECORD_KEPT_MS = 7 * 24 * 3600_000;

type Claimed = { id: Id<"page_clears">; slug: string; seq: number };

export const claim = internalMutation({
  args: {},
  handler: async (ctx): Promise<Claimed[]> => {
    const now = Date.now();
    const rows = await ctx.db.query("page_clears").withIndex("by_due", (q) => q.gt("due_at", 0).lte("due_at", now)).take(BATCH);
    for (const row of rows) await ctx.db.patch(row._id, { due_at: now + LEASE_MS, attempts: row.attempts + 1 });
    return rows.map((row) => ({ id: row._id, slug: row.slug, seq: row.seq }));
  },
});

export const settle = internalMutation({
  args: {
    claimed: v.array(v.object({ id: v.id("page_clears"), slug: v.string(), seq: v.number() })),
    error: v.optional(v.string()),
    retry_after_ms: v.optional(v.number()),
    /** Trying again cannot help. */
    final: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<void> => {
    const now = Date.now();
    const runs = new Set<number>();
    for (const { id, seq } of args.claimed) {
      const row = await ctx.db.get(id);
      // Changed again since the claim: that change set its own time and run.
      if (!row || row.seq !== seq) continue;
      if (args.error === undefined) {
        await ctx.db.delete(id);
        continue;
      }
      const over = args.final || now - row.requested_at > GIVE_UP_MS;
      const wait = Math.max(RETRY_MS[Math.min(row.attempts, RETRY_MS.length) - 1], args.retry_after_ms ?? 0);
      await ctx.db.patch(id, { last_error: args.error.slice(0, 500), due_at: over ? undefined : now + wait });
      if (!over) runs.add(wait);
    }
    // A full batch may have left more behind it.
    if (runs.size && args.claimed.length === BATCH) runs.add(RETRY_MS[0]);
    for (const wait of runs) await ctx.scheduler.runAfter(wait, internal.pageClears.drain, {});
  },
});

async function askEdge(slugs: string[]): Promise<{ error?: string; retry_after_ms?: number; final?: boolean }> {
  const edge = pageEdgeOrigin();
  const secret = process.env.EDGE_CLEAR_SECRET;
  if (!edge) return { error: "This deployment has no page edge", final: true };
  if (!secret) return { error: "EDGE_CLEAR_SECRET is not set", final: true };
  try {
    const res = await fetch(`${edge}/_clear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ slugs }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) return {};
    const retry = Number(res.headers.get("Retry-After"));
    return { error: `Edge ${res.status}: ${(await res.text()).slice(0, 300)}`, ...(retry > 0 ? { retry_after_ms: Math.min(retry, 60) * 1000 } : {}) };
  } catch (e) {
    return { error: `Edge unreachable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export const drain = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    for (;;) {
      const claimed: Claimed[] = await ctx.runMutation(internal.pageClears.claim, {});
      if (!claimed.length) return;
      const { error, retry_after_ms, final } = await askEdge(claimed.map((c) => c.slug));
      await ctx.runMutation(internal.pageClears.settle, { claimed, error, retry_after_ms, final });
      if (error !== undefined) {
        console.error(`[page clears] ${claimed.length} page(s) not cleared: ${error}`);
        if (!final) return;
      }
    }
  },
});

/** Runs what a died run left behind, and drops old records. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    const now = Date.now();
    const due = await ctx.db.query("page_clears").withIndex("by_due", (q) => q.gt("due_at", 0).lte("due_at", now)).first();
    if (due) await ctx.scheduler.runAfter(0, internal.pageClears.drain, {});
    for (const row of await ctx.db.query("page_clears").withIndex("by_due", (q) => q.eq("due_at", undefined)).take(200)) {
      if (now - row.requested_at > RECORD_KEPT_MS) await ctx.db.delete(row._id);
    }
  },
});

/** Clears not done: waiting or being retried, and ended without success in the last week. */
export const status = internalQuery({
  args: {},
  handler: async (ctx) => {
    const show = (row: { slug: string; requested_at: number; attempts: number; last_error?: string }) => ({
      slug: row.slug, requested_at: new Date(row.requested_at).toISOString(), attempts: row.attempts, last_error: row.last_error ?? null,
    });
    return {
      waiting: (await ctx.db.query("page_clears").withIndex("by_due", (q) => q.gt("due_at", 0)).take(200)).map(show),
      given_up: (await ctx.db.query("page_clears").withIndex("by_due", (q) => q.eq("due_at", undefined)).order("desc").take(200)).map(show),
    };
  },
});
