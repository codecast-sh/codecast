// The liveness facts of ONE session, for the surface that has it open. The
// inbox overlays (conversations.sessionsLiveness and its team twin) cover the
// scan's window, so on a busy account an open worker or an old session is in
// neither, and its row says nothing about whether it runs, waits or where: a
// plan waiting for approval read as asleep. The same derivation as the
// overlays, and the same admission as the row (getInboxSessionsByIds).
//
// Every open tab may hold one, so it reads this session alone, by index, and
// never its children: a lead's page would re-run on every child's beat. What
// the children decide (producing_until, the child_ rollup, placement) is the
// overlays' to say, so it is left out here, and the store's merge for this
// read touches only the facts it carries (applyInboxLivenessPayload).
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { inboxEpoch } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import { query } from "./functions";
import { deriveLivenessAt, escalatedToCaller, readLivenessRowInputs, sessionMapsFromManagedRows, type LivenessFields } from "./conversations";
import { sessionOwnerRow } from "./sessionOwners";

type OpenSessionLiveness = Omit<LivenessFields, "producing_until">;

// A conversation has one managed row, a few after restarts.
const MANAGED_ROW_CAP = 5;

export const forOpen = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args): Promise<{ liveness: Record<string, OpenSessionLiveness> }> => {
    const userId = await getAuthUserId(ctx);
    return { liveness: userId ? await collectSessionLiveness(ctx, userId, args.conversation_id) : {} };
  },
});

/** Auth-free body of forOpen, exported for tests. */
export async function collectSessionLiveness(ctx: any, userId: Id<"users">, ref: string): Promise<Record<string, OpenSessionLiveness>> {
  const id = ctx.db.normalizeId("conversations", ref);
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv) return {};
  const mine = conv.user_id.toString() === userId.toString();
  if (!mine && !(await sessionOwnerRow(ctx, conv._id, userId)) && !(await escalatedToCaller(ctx, conv, userId))) return {};
  const now = inboxEpoch(Date.now());
  const [runner, newest] = await Promise.all([
    ctx.db.get(conv.user_id),
    ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
      .order("desc")
      .take(MANAGED_ROW_CAP),
  ]);
  // Oldest first, as the maps are built: the newest row's facts win.
  const own = newest.reverse().filter((m: any) => m.user_id?.toString() === conv.user_id.toString());
  const maps = sessionMapsFromManagedRows(own, now, runner?.daemon_last_seen);
  const reads = await readLivenessRowInputs(ctx, conv, maps, now);
  const { producing_until: _children, ...facts } = deriveLivenessAt(conv, maps, reads, null, now);
  return { [conv._id.toString()]: facts };
}
