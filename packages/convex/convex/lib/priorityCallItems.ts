// The call action items a priority takes up (prioritiesSchema `call_items`):
// the pass cites them by the ids its prompt showed (lib/priorityPass
// mergePriorities), applyPlan and a person's merge append them here. The calls
// page reads them to show what each call became on whose list.

import type { Doc, Id } from "../_generated/dataModel";

/** The most items one priority keeps, newest kept: a long-lived priority cited by call after call stays a small row. */
export const CALL_ITEMS_MAX = 40;

export type StoredCallItem = NonNullable<Doc<"priorities">["call_items"]>[number];

const sameItem = (a: { call: Id<"transcripts">; item: string }, b: { call: Id<"transcripts">; item: string }) =>
  String(a.call) === String(b.call) && a.item.trim().toLowerCase() === b.item.trim().toLowerCase();

/** `have` with each of `add` it lacks after it, newest CALL_ITEMS_MAX kept; null when nothing is new. */
export function withCallItems(have: StoredCallItem[], add: StoredCallItem[]): StoredCallItem[] | null {
  const out = [...have];
  for (const it of add) if (!out.some((x) => sameItem(x, it))) out.push(it);
  return out.length === have.length ? null : out.slice(-CALL_ITEMS_MAX);
}

/** The transcript a pass named a call by: its short id ("cl-12"), or its id when it had none (priorityPassInputs callsIn). */
export async function callIdOf(ctx: { db: any }, ref: string): Promise<Id<"transcripts"> | null> {
  const byShort: Doc<"transcripts"> | null = await ctx.db.query("transcripts").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
  if (byShort) return byShort._id;
  const id = ctx.db.normalizeId("transcripts", ref);
  return id && (await ctx.db.get(id)) ? id : null;
}

/** Appends items to a priority's call items; writes nothing when it holds them all. */
export async function appendCallItems(ctx: { db: any }, priorityId: Id<"priorities">, add: StoredCallItem[]): Promise<void> {
  if (!add.length) return;
  const row: Doc<"priorities"> | null = await ctx.db.get(priorityId);
  if (!row) return;
  const next = withCallItems(row.call_items ?? [], add);
  if (next) await ctx.db.patch(priorityId, { call_items: next });
}
