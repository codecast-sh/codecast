// A child taken down by its lead's stash rides that stash (inbox_stash_ride)
// instead of holding one of its own, so it comes back under the lead however the
// lead returns. The pure rule is shared (stashedAtOf, stashRideLeadIdOf); this
// loads the lead for the server's readers and writes the ride for the cascade.
import { stashedAtOf, stashRideLeadIdOf } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { isTeamOwnedConversation, viewerTriageFor } from "./viewerTriage";

type Db = { db: { get(id: any): Promise<any> } };

/** The stash a row is under, its lead's ride included (shared stashedAtOf). */
export async function stashedAtWithRide(ctx: Db, conv: any): Promise<number | null> {
  if (conv.inbox_stashed_at || conv.inbox_stash_ride == null) return conv.inbox_stashed_at ?? null;
  const leadId = stashRideLeadIdOf(conv);
  return stashedAtOf(conv, leadId ? await ctx.db.get(leadId) : null);
}

/** Whether this person stashed the row: their own stamp on a team session, else
 *  the row's, its lead's stash included. */
export async function stashedForViewer(ctx: { db: any }, userId: Id<"users">, conv: any): Promise<boolean> {
  if (await isTeamOwnedConversation(ctx, conv._id, conv)) return !!(await viewerTriageFor(ctx, userId, conv._id)).inbox_stashed_at;
  return !!(await stashedAtWithRide(ctx, conv));
}

/** Mark a child as riding its lead's stash `stamp`. False when it holds a
 *  stash of its own (the person's act, kept) or already rides this one. */
export async function rideLeadStash(ctx: { db: { patch(id: any, patch: Record<string, unknown>): Promise<void> } }, child: any, stamp: number): Promise<boolean> {
  if (child.inbox_stashed_at || child.inbox_stash_ride === stamp) return false;
  await ctx.db.patch(child._id, { inbox_stash_ride: stamp });
  return true;
}
