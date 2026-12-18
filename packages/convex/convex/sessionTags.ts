// Tagging a person into a session (ct-112021, Cam's idea 2). A send whose words
// name a teammate with @ (shared/contracts/sessionTags.ts) tells that teammate:
// "Ashot tagged you into <session>", on the bell and as a push, opening the
// session, where they see the agent working and can type. The composer fires
// the dispatch side effect `tagIntoSession` right after the send.
//
// A teammate who cannot type into the session is not told by a tag alone: a
// note that opens nothing is a dead end. The answer says who, and whether the
// writer may bring them in. Only an owner may, on a session routed to a team
// the person is on, and only after confirming (`bring_in` names them): that
// gives them the session to read (conversation_read_grants, as an owner's
// comment mention does) and to send into (an approved collab_grants row).

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { checkConversationAccess, isConversationOwner, isTeamMember } from "./privacy";
import { canSendProductMessage } from "./pendingMessages";
import { emitNotification } from "./notificationRouter";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { internal } from "./_generated/api";
import { taggedPeople, type SessionTagResult } from "@codecast/shared/contracts/sessionTags";

const SNIPPET = 160;

/** The people the writer may tag: the session's team, else every team the writer is on. */
async function candidates(ctx: MutationCtx, writer: Id<"users">, conversation: Doc<"conversations">): Promise<Doc<"users">[]> {
  const teamIds = conversation.team_id
    ? [conversation.team_id]
    : (await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", writer)).collect()).map((m: any) => m.team_id);
  const seen = new Map<string, Doc<"users">>();
  for (const teamId of teamIds) {
    const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
    for (const m of members) {
      if (seen.has(String(m.user_id))) continue;
      const user = await ctx.db.get(m.user_id);
      if (user) seen.set(String(user._id), user);
    }
  }
  return [...seen.values()];
}

/** Whether a tag reaches them: they can type into it (or, on a hosted session only its owner drives, read it). */
async function reachable(ctx: MutationCtx, userId: Id<"users">, conversation: Doc<"conversations">): Promise<boolean> {
  if (await canSendProductMessage(ctx, userId, conversation)) return true;
  return isHostedAgentType(conversation.agent_type) && !!(await checkConversationAccess(ctx, userId, conversation));
}

/** An owner's confirmed bring-in: the session to read and to send into. */
async function bringIn(ctx: MutationCtx, conversation: Doc<"conversations">, userId: Id<"users">, by: Id<"users">, person: Doc<"users">): Promise<void> {
  const now = Date.now();
  const read = await ctx.db.query("conversation_read_grants").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversation._id).eq("user_id", userId)).first();
  if (!read) await ctx.db.insert("conversation_read_grants", { conversation_id: conversation._id, user_id: userId, granted_by: by, source: "mention", created_at: now });
  const send = await ctx.db.query("collab_grants").withIndex("by_conversation_grantee", (q: any) => q.eq("conversation_id", conversation._id).eq("grantee_user_id", userId)).first();
  const granted = { status: "granted" as const, updated_at: now };
  if (send) await ctx.db.patch(send._id, granted);
  else await ctx.db.insert("collab_grants", {
    conversation_id: conversation._id, grantee_user_id: userId, owner_user_id: conversation.user_id,
    grantee_name: person.name ?? person.github_username ?? undefined, grantee_image: person.image ?? person.github_avatar_url ?? undefined,
    created_at: now, ...granted,
  });
}

const display = (u: Doc<"users">) => u.name || u.github_username || "Someone";

export async function tagCore(
  ctx: MutationCtx,
  writerId: Id<"users">,
  args: { conversation_id: string; content: string; bring_in?: string[] },
): Promise<SessionTagResult | { error: string }> {
  const id = ctx.db.normalizeId("conversations", args.conversation_id);
  const conversation = id ? await ctx.db.get(id) : null;
  if (!conversation) return { error: "This session could not be found" };
  if (!(await canSendProductMessage(ctx, writerId, conversation))) return { error: "You cannot send into this session" };
  const people = taggedPeople(args.content, await candidates(ctx, writerId, conversation), String(writerId));
  const owns = await isConversationOwner(ctx, writerId, conversation);
  const blocked = !owns ? "not_owner" as const : !conversation.team_id ? "personal" as const : undefined;
  const result: SessionTagResult = { tagged: [], need_access: [], can_bring_in: !blocked, ...(blocked ? { bring_in_blocked: blocked } : {}) };
  if (!people.length) return result;
  const writer = await ctx.db.get(writerId);
  const title = conversation.title?.trim() || "a session";
  const words = args.content.trim().replace(/\s+/g, " ");
  const bring = new Set(args.bring_in ?? []);
  // A bring-in follows the first tag of the same words: only the people it names, so nobody is told twice.
  for (const person of bring.size ? people.filter((p) => bring.has(String(p._id))) : people) {
    if (!(await reachable(ctx, person._id, conversation))) {
      const mayBring = result.can_bring_in && bring.has(String(person._id)) && (await isTeamMember(ctx, person._id, conversation.team_id!));
      if (!mayBring) {
        result.need_access.push({ id: String(person._id), name: display(person) });
        continue;
      }
      await bringIn(ctx, conversation, person._id, writerId, person);
    }
    await ctx.runMutation(internal.notificationRouter.ensureSubscribed, { user_id: person._id, entity_type: "conversation", entity_id: String(conversation._id), reason: "mentioned", via: "human" });
    await emitNotification(ctx, {
      event_type: "mention",
      actor_user_id: writerId,
      entity_type: "conversation",
      entity_id: String(conversation._id),
      conversation_id: conversation._id,
      direct_recipient_id: person._id,
      message: `${writer ? display(writer) : "Someone"} tagged you into "${title}"`,
      push_subtitle: title,
      push_body: words.length > SNIPPET ? `${words.slice(0, SNIPPET - 1)}…` : words,
    });
    result.tagged.push({ id: String(person._id), name: display(person) });
  }
  return result;
}

/** The dispatch side effect (dispatch.ts). A refusal is returned, not thrown: the outbox would redrive a throw forever. */
export const SESSION_TAG_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  tagIntoSession: async (ctx, userId, [conversationId, content, bringInIds]: [string, string, string[] | undefined]) =>
    tagCore(ctx, userId, { conversation_id: conversationId, content, bring_in: Array.isArray(bringInIds) ? bringInIds.map(String) : undefined }),
};
