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
// overlays' to say, so it is left out here, and the client writes only the
// facts this read carries (useSyncOpenSessionLiveness).
//
// A teammate's session comes with its inbox row too: the sync log goes to a
// session's owners alone, so nothing else refreshes the row a link or a search
// left in the reader's store, and it kept the state it was opened with.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { inboxEpoch } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import { query } from "./functions";
import { deriveLivenessAt, escalatedToCaller, readLivenessRowInputs, sessionMapsFromManagedRows, viewerInboxRow, type LivenessFields } from "./conversations";
import { canAccessConversation } from "./lib/access";
import { makeMemoGet } from "./lib/inboxOwners";
import { listingRule } from "./lib/ownedChildRows";
import { sessionOwnerRow } from "./sessionOwners";

type OpenSessionLiveness = Omit<LivenessFields, "producing_until">;
type OpenSessionRead = { liveness: Record<string, OpenSessionLiveness>; row?: any };

// A conversation has one managed row, a few after restarts.
const MANAGED_ROW_CAP = 5;

export const forOpen = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args): Promise<OpenSessionRead> => {
    const userId = await getAuthUserId(ctx);
    return userId ? await collectOpenSession(ctx, userId, args.conversation_id) : { liveness: {} };
  },
});

/** Auth-free body of forOpen, exported for tests. */
export async function collectOpenSession(ctx: any, userId: Id<"users">, ref: string): Promise<OpenSessionRead> {
  const id = ctx.db.normalizeId("conversations", ref);
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv) return { liveness: {} };
  const mine = conv.user_id.toString() === userId.toString();
  const listedToMe = mine || !!(await sessionOwnerRow(ctx, conv._id, userId)) || (await escalatedToCaller(ctx, conv, userId));
  if (!listedToMe && !(await canAccessConversation(ctx, userId, conv))) return { liveness: {} };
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
  const liveness = { [conv._id.toString()]: facts };
  if (listedToMe || (conv.status !== "active" && conv.status !== "completed")) return { liveness };
  // The owner's inbox pin is theirs: the reader's own is in their sidebar.
  return { liveness, row: await viewerInboxRow(ctx, { ...conv, inbox_pinned_at: undefined }, userId, null, now, makeMemoGet(ctx), listingRule(ctx, userId), { auq: true, children: true }) };
}
