// The title a priority's own session carries: the priority's own, as a person
// reads it. No `pri-N`: the inbox's rank chip marks the session as the
// priority's own, and an id in a title is noise. A leaf (no function
// definitions), so the priority writers and the spawner share it without a cycle.
import type { Id } from "../_generated/dataModel";

const MAX = 80;

export function prioritySessionTitle(priorityTitle: string): string {
  return priorityTitle.slice(0, MAX);
}

type Ctx = { db: { get: (id: Id<"conversations">) => Promise<{ _id: Id<"conversations">; title?: string } | null>; patch: (id: Id<"conversations">, fields: { title: string }) => Promise<void> } };

/**
 * A priority renamed from `from` to `to` (by its person or the pass): its own
 * session follows, unless someone renamed the session since, so it no longer
 * carries the priority's old title (bare, or behind the `pri-N` older
 * sessions began with).
 */
export async function followPriorityRename(ctx: Ctx, p: { session_id?: Id<"conversations"> | null; short_id: string }, from: string, to: string): Promise<void> {
  if (!p.session_id || from === to) return;
  const conv = await ctx.db.get(p.session_id);
  if (!conv) return;
  const was = [prioritySessionTitle(from), `${p.short_id} ${from}`.slice(0, MAX)];
  if (!was.includes(conv.title ?? "")) return;
  await ctx.db.patch(conv._id, { title: prioritySessionTitle(to) });
}
