import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { rehomeUndeliveredMessages } from "../pendingMessages";
import { forgetBlockedAsk } from "./blockedTold";
import { handRoleTriggersToRunner } from "./agentTaskRows";
import { writeStarterRowOnMove } from "../sessionOwners";
import { getOwnerMembership, isVisibilityShareable, teamReadLevel } from "../privacy";
import { currentMembershipVisibility } from "../teamVisibility";

// A conversation changed runner (a cross-account move or a device claim):
// what waits on it follows, the messages not yet delivered and the role
// triggers that wake it, so the new runner's daemon serves both, and under the
// owners model the person who started it keeps it as a written owner. What its
// team may read of it stays as it was, and requests to read or send into it are
// the new runner's to answer.
export async function followNewRunner(ctx: any, conversationId: Id<"conversations">, runnerId: Id<"users">, previousRunnerId: Id<"users">): Promise<void> {
  await keepTeamReadLevel(ctx, conversationId, previousRunnerId);
  await handAccessToRunner(ctx, conversationId, runnerId);
  await rehomeUndeliveredMessages(ctx, conversationId, runnerId);
  await handRoleTriggersToRunner(ctx, conversationId);
  await writeStarterRowOnMove(ctx, conversationId);
  // What it asked the account it left, unless that person still owns it.
  const moved = await ctx.db.get(conversationId);
  if (moved?.blocked_told && String(moved.blocked_told) !== String(moved.owner_user_id ?? moved.user_id)) await forgetBlockedAsk(ctx, moved);
}

// A session with no level of its own is read at its runner's level in the team
// (privacy.ts teamReadLevelSync), so a new runner who shares summaries would
// close it to everyone who could read it, the person it came from included, and
// one who shares in full would open a summary, or a session the team could not
// see at all. The level it had is written on the session instead. A new runner
// who shows the team no sessions at all (hidden, activity only) still wins:
// that gate no session may pass.
async function keepTeamReadLevel(ctx: any, conversationId: Id<"conversations">, previousRunnerId: Id<"users">): Promise<void> {
  const moved = await ctx.db.get(conversationId);
  if (!moved?.team_id) return;
  const before = await teamReadLevel(ctx, { ...moved, user_id: previousRunnerId });
  if (before === (await teamReadLevel(ctx, moved))) return;
  // Its own mutation (runnerChange.ts), so devices.ts does not load what a visibility write loads.
  const write = (level: "full" | "summary" | "private") => ctx.runMutation(internal.runnerChange.setTeamReading, { conversation_id: conversationId, level });
  if (before === "none") {
    await write("private");
    return;
  }
  const membership = await getOwnerMembership(ctx, moved.user_id, moved.team_id);
  if (!isVisibilityShareable(currentMembershipVisibility(membership))) return;
  await write(before === "content" ? "full" : "summary");
}

/** A session changed runner: its requests and grants are the new runner's to
 *  answer and revoke, and what still waits is told to them. */
async function handAccessToRunner(ctx: any, conversationId: Id<"conversations">, runnerId: Id<"users">): Promise<void> {
  const rows: Doc<"collab_grants">[] = await ctx.db
    .query("collab_grants")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
  for (const row of rows) {
    if (String(row.owner_user_id) !== String(runnerId)) await ctx.db.patch(row._id, { owner_user_id: runnerId });
    if (row.status !== "requested" || row.grantee_user_id === runnerId) continue;
    const name = row.grantee_name || "A teammate";
    await ctx.runMutation(internal.notificationRouter.emit, {
      event_type: "permission_request" as const,
      actor_user_id: row.tagged_by ?? row.grantee_user_id,
      entity_type: "conversation" as const,
      entity_id: String(conversationId),
      message: row.tagged_by ? `${name} was tagged into this session and can't see it yet`
        : row.wants === "read" ? `${name} wants to read this session`
        : `${name} wants to send messages and run commands in this session`,
      conversation_id: conversationId,
      direct_recipient_id: runnerId,
    });
  }
}
