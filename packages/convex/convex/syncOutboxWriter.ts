import { internal } from "./_generated/api";
import {
  buildCargo, cargoBytes, CARGO_MAX_BYTES, isLifecycleEntity, mergeCargo, payloadsDisabled,
  type ActionExtra, type LifecycleEntity, type SyncAckCollector, type SyncOp,
} from "./syncLog";
import type { ChangeEntity } from "./changeLog";

/** Schedule a drain of this slot's scope and record it on the slot. */
export async function scheduleDrain(ctx: any, id: string, delay = 0): Promise<void> {
  const drain_job = await ctx.scheduler.runAfter(delay, (internal as any).syncOutbox.drain, { id });
  await ctx.db.patch(id, { drain_job });
}

export function attachSyncOutbox(ctx: any, collector: SyncAckCollector): void {
  collector.receipts = [];
  // One drain per scope per transaction: a drain delivers up to DRAIN_SLOTS of
  // the scope's pending slots and schedules the next, so a second one this
  // transaction schedules would wake to find nothing left. Deduping across
  // transactions needs a shared per-scope marker, and that made busy scopes'
  // saves exhaust their retries (plans:updateStatus, 2026-10-14), so it stops
  // at the transaction.
  const scheduled = new Set<string>();
  collector.enqueue = async (scopeKey, entityType, entityId, op, extra) => {
    const receipt = await enqueueSyncAction(ctx, scopeKey, entityType, entityId, op, extra, scheduled);
    const existing = collector.receipts!.find((r) => r.id === receipt.id);
    if (existing) existing.revision = receipt.revision;
    else collector.receipts!.push(receipt);
  };
}

export async function enqueueSyncAction(
  ctx: any, scopeKey: string, entityType: ChangeEntity | LifecycleEntity,
  entityId: string, op: SyncOp, extra: ActionExtra = {}, scheduled?: Set<string>,
) {
  const existing = await ctx.db.query("sync_outbox")
    .withIndex("by_scope_entity", (q: any) => q.eq("scope_key", scopeKey).eq("entity_id", entityId))
    .unique();
  const revision = (existing?.revision ?? 0) + 1;
  let cargo;
  let access;
  let events;
  if (isLifecycleEntity(entityType)) {
    events = [...(existing?.events ?? []), { op, revision }];
  } else if (op === "upsert") {
    const doc = extra.fullDoc ? await extra.fullDoc() : null;
    const incoming = doc && extra.table && !payloadsDisabled()
      ? { ...buildCargo(extra.table, doc, { full: true }), unset: extra.cargo?.unset, omitted: extra.cargo?.omitted }
      : extra.cargo ?? { partial: true };
    cargo = mergeCargo(existing?.pending && existing.op === "upsert" ? existing.cargo : null, incoming);
    if (cargoBytes(cargo) > CARGO_MAX_BYTES) cargo = { partial: true, omitted: cargo.omitted };
    access = extra.access ? await extra.access() : undefined;
  }
  const fields = {
    scope_key: scopeKey, entity_type: entityType, entity_id: entityId,
    revision, pending: true, updated_at: Date.now(), op, cargo, access, events,
  };
  const id = existing?._id ?? await ctx.db.insert("sync_outbox", {
    ...fields, delivered_revision: 0, position: 0,
  });
  if (existing) await ctx.db.patch(id, fields);
  if (!existing?.pending && ctx.scheduler && !scheduled?.has(scopeKey)) {
    scheduled?.add(scopeKey);
    await scheduleDrain(ctx, id, 25);
  }
  return { id: String(id), revision, scope_key: scopeKey, entity_type: entityType, entity_id: entityId };
}
