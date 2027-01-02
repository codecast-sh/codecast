// Asking to read one session. A teammate whose team sees a session as a summary
// asks the person running it; the request waits in collab_grants beside the
// send requests (`wants: "read"`) and is answered from the same card. A yes
// writes a `request` conversation_read_grants row, which checkConversationAccess
// honours while the reader is on the session's team. It gives reading only:
// every send-side check skips a `wants: "read"` row.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { canTeamMemberReadSummary, checkConversationAccess, isTeamMember } from "../privacy";
import { personNameFor } from "./personNaming";

type Db = { db: any };
export type ReadRequestStatus = "requested" | "denied";

const grantRow = (ctx: Db, conversationId: Id<"conversations">, userId: Id<"users">): Promise<Doc<"collab_grants"> | null> =>
  ctx.db
    .query("collab_grants")
    .withIndex("by_conversation_grantee", (q: any) => q.eq("conversation_id", conversationId).eq("grantee_user_id", userId))
    .first();

const readRow = (ctx: Db, conversationId: Id<"conversations">, userId: Id<"users">): Promise<Doc<"conversation_read_grants"> | null> =>
  ctx.db
    .query("conversation_read_grants")
    .withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversationId).eq("user_id", userId))
    .first();

/** The read grant the runner gave this person by name (a bring-in, or a yes to
 *  their request), which Revoke takes back. A comment mention's is not one. */
export async function namedReadGrant(ctx: Db, conversationId: Id<"conversations">, userId: Id<"users">): Promise<Doc<"conversation_read_grants"> | null> {
  const read = await readRow(ctx, conversationId, userId);
  return read?.source === "bring_in" || read?.source === "request" ? read : null;
}

/** Where this viewer's own request to read stands, for the summary they see meanwhile. */
export async function readRequestStatus(ctx: Db, conversationId: Id<"conversations">, userId: Id<"users">): Promise<ReadRequestStatus | null> {
  const row = await grantRow(ctx, conversationId, userId);
  if (row?.wants !== "read") return null;
  return row.status === "requested" ? "requested" : row.status === "denied" ? "denied" : null;
}

/** A teammate who sees the summary asks the runner to read the session. Asking
 *  again while it waits rings nobody; after a no or a revoke it asks anew. */
export async function requestReadAccessFor(ctx: any, userId: Id<"users">, rawId: string): Promise<{ status: "requested" | "readable" }> {
  const id = ctx.db.normalizeId("conversations", rawId);
  const conversation: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
  if (!conversation) throw new Error("Conversation not found");
  if ((await checkConversationAccess(ctx, userId, conversation)) !== "denied") return { status: "readable" };
  if (!(await canTeamMemberReadSummary(ctx, userId, conversation))) throw new Error("This conversation isn't shared with you");

  const existing = await grantRow(ctx, conversation._id, userId);
  if (existing?.status === "requested" && existing.wants === "read") return { status: "requested" };
  const user = await ctx.db.get(userId);
  const name = personNameFor(user, null);
  const now = Date.now();
  const asked = {
    owner_user_id: conversation.user_id,
    status: "requested" as const,
    wants: "read" as const,
    tagged_by: undefined,
    grantee_name: name,
    grantee_image: user?.image || user?.github_avatar_url,
    updated_at: now,
  };
  if (existing) await ctx.db.patch(existing._id, asked);
  else await ctx.db.insert("collab_grants", { conversation_id: conversation._id, grantee_user_id: userId, created_at: now, ...asked });
  await ctx.runMutation(internal.notificationRouter.emit, {
    event_type: "permission_request" as const,
    actor_user_id: userId,
    entity_type: "conversation" as const,
    entity_id: String(conversation._id),
    message: `${name} wants to read this session`,
    conversation_id: conversation._id,
    direct_recipient_id: conversation.user_id,
  });
  return { status: "requested" };
}

/** The runner's yes: the session to read, for someone still on its team. */
export async function grantReadAccess(ctx: any, grant: Doc<"collab_grants">, runnerId: Id<"users">): Promise<void> {
  const conversation: Doc<"conversations"> | null = await ctx.db.get(grant.conversation_id);
  if (!conversation?.team_id || !(await isTeamMember(ctx, grant.grantee_user_id, conversation.team_id))) {
    throw new Error("They are no longer on this session's team");
  }
  // One row per person: a mention's grant is taken over, so Revoke ends it.
  const read = await readRow(ctx, conversation._id, grant.grantee_user_id);
  if (read) await ctx.db.patch(read._id, { source: "request", granted_by: runnerId });
  else await ctx.db.insert("conversation_read_grants", { conversation_id: conversation._id, user_id: grant.grantee_user_id, granted_by: runnerId, source: "request", created_at: Date.now() });
  await ctx.runMutation(internal.notificationRouter.emit, {
    event_type: "mention" as const,
    actor_user_id: runnerId,
    entity_type: "conversation" as const,
    entity_id: String(conversation._id),
    message: `${personNameFor(await ctx.db.get(runnerId), null)} let you read "${conversation.title?.trim() || "a session"}"`,
    conversation_id: conversation._id,
    direct_recipient_id: grant.grantee_user_id,
  });
}

/** The dispatch side effect (dispatch.ts, through SESSION_TAG_SIDE_EFFECTS). */
export const requestReadAccess = (ctx: any, userId: Id<"users">, [conversationId]: [string]) => requestReadAccessFor(ctx, userId, String(conversationId));
