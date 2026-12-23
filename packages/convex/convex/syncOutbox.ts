import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, query } from "./functions";
import { appendOutboxBatch, isLifecycleEntity, syncLogDisabled } from "./syncLog";
import { heldKeysFor } from "./lib/accessKeys";
import { pendingJob } from "./lib/pendingJob";
import { scheduleDrain } from "./syncOutboxWriter";

const BATCH_SIZE = 32;

export async function drainSyncOutbox(ctx: any, id: string) {
  if (syncLogDisabled()) return;
  const first = await ctx.db.get(id);
  if (!first?.pending) return;
  // A new slot schedules its own drain. Leave the future end of the index
  // out of this transaction so a new save there cannot invalidate the batch.
  // Read one extra slot to continue without scanning the index again.
  const through = Math.max(Date.now(), first.updated_at);
  const batch = await ctx.db.query("sync_outbox")
    .withIndex("by_scope_pending", (q: any) => q.eq("scope_key", first.scope_key).eq("pending", true).lte("updated_at", through))
    .take(BATCH_SIZE + 1);
  const rows = batch.slice(0, BATCH_SIZE);
  const slots = rows.map((row: any) => {
    const events = isLifecycleEntity(row.entity_type) ? (row.events ?? []).slice(0, 32) : null;
    return {
      entityType: row.entity_type, entityId: row.entity_id,
      ops: events ? events.map((event: { op: string }) => event.op) : [row.op],
      extra: { cargo: row.cargo, access: async () => row.access ?? null },
      revision: events?.at(-1)?.revision ?? row.revision,
      remaining: events ? row.events?.slice(events.length) : undefined,
    };
  });
  const positions = await appendOutboxBatch(ctx.db, first.scope_key, slots);
  await Promise.all(rows.map(async (row: any, i: number) => {
    const { remaining, revision: deliveredRevision } = slots[i];
    const position = slots[i].ops.length ? positions[i] : row.position;
    const pending = !!remaining?.length;
    await ctx.db.patch(row._id, {
      delivered_revision: deliveredRevision, position, pending,
      cargo: undefined, access: undefined, events: pending ? remaining : undefined,
      drain_job: pending ? row.drain_job : undefined,
    });
    // Another save's drain for a slot this pass delivered would wake to find
    // nothing: cancel it. The running drain is the one scheduled for `id`.
    if (!pending && row._id !== id && (await pendingJob(ctx, row.drain_job))) await ctx.scheduler.cancel(row.drain_job);
  }));
  // A lifecycle slot can still have events left. It precedes the overflow
  // slot in the same index order and needs the next pass first.
  const unfinished = slots.findIndex((slot: any) => slot.remaining?.length);
  const next = unfinished < 0 ? batch[BATCH_SIZE] : rows[unfinished];
  if (next && (next._id === id || !(await pendingJob(ctx, next.drain_job)))) await scheduleDrain(ctx, next._id);
}

export const drain = internalMutation({
  args: { id: v.id("sync_outbox") },
  handler: async (ctx, { id }) => drainSyncOutbox(ctx, id),
});

// Recovery runs in two halves. A query finds the scopes whose pending slots
// have no drain coming; each then gets one from its own short mutation. One
// mutation doing both read the head of the pending index, which every save and
// every drain writes, so under load it lost each retry and up to 13 passes in
// a row never ran (2026-12-21).
export const planRecovery = internalQuery({
  args: {},
  handler: async (ctx): Promise<Id<"sync_outbox">[]> => {
    if (syncLogDisabled()) return [];
    const rows = await ctx.db.query("sync_outbox")
      .withIndex("by_pending", (q) => q.eq("pending", true)).take(100);
    // A scope with a drain still waiting needs no other; one runs late when
    // the scheduler is behind, and a new one every minute only adds to that.
    const covered = new Set<string>();
    for (const row of rows) if (await pendingJob(ctx, row.drain_job)) covered.add(row.scope_key);
    const stranded: Id<"sync_outbox">[] = [];
    for (const row of rows) {
      if (covered.has(row.scope_key)) continue;
      covered.add(row.scope_key);
      stranded.push(row._id);
    }
    return stranded;
  },
});

/** Give one stranded slot a drain, unless it was delivered or got one since the plan. */
export const recoverSlot = internalMutation({
  args: { id: v.id("sync_outbox") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row?.pending || (await pendingJob(ctx, row.drain_job))) return;
    await scheduleDrain(ctx, id);
  },
});

export const recover = internalAction({
  args: {},
  handler: async (ctx) => {
    const stranded: Id<"sync_outbox">[] = await ctx.runQuery(internal.syncOutbox.planRecovery, {});
    for (const id of stranded) {
      try {
        await ctx.runMutation(internal.syncOutbox.recoverSlot, { id });
      } catch (e) {
        // One busy slot costs only itself; the next pass tries it again.
        console.error(`[syncOutbox] recover ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  },
});

export const status = internalQuery({
  args: {},
  handler: async (ctx) => {
    const pending = await ctx.db.query("sync_outbox")
      .withIndex("by_pending", (q) => q.eq("pending", true)).take(1001);
    return { pending: pending.length, truncated: pending.length === 1001,
      oldestAgeMs: pending.length ? Date.now() - pending[0].updated_at : 0 };
  },
});

export async function readDeliveryReceipts(db: any, receipts: Array<{ id: string; revision: number }>, heldKeys: ReadonlySet<string>) {
  return Promise.all(receipts.slice(0, 100).map(async ({ id, revision }) => {
    const row = await db.get(id);
    if (!row || !heldKeys.has(row.scope_key)) return { id, revision, revoked: true as const };
    return { id, revision: row.delivered_revision, scope_key: row.scope_key, position: row.position };
  }));
}

export const getReceipts = query({
  args: { receipts: v.array(v.object({ id: v.id("sync_outbox"), revision: v.number() })) },
  handler: async (ctx, { receipts }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return readDeliveryReceipts(ctx.db, receipts, new Set(await heldKeysFor(ctx, userId)));
  },
});
