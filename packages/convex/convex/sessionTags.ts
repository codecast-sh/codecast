// Tagging a person into a session (ct-112021, Cam's idea 2). A person's send
// whose typed words name a teammate with @ (shared/contracts/sessionTags.ts)
// tells that teammate: "Ashot tagged you into <session>", on the bell and as a
// push, opening the session, where they see the agent working and can type.
// Every composer's send reaches enqueuePendingMessage, which schedules tagSent,
// so the web, the phone and every other composer tag the same way.
//
// A teammate who cannot see a private session is not told by a tag alone: a
// note that opens nothing is a dead end. Their tag becomes a request beside the
// runner's composer (a `requested` collab_grants row naming who tagged them),
// and when someone else tagged them the runner is told. Only the runner may
// bring them in, after confirming (`bringIntoSession`): the session to read (a
// `bring_in` conversation_read_grants row) and to send into (the request,
// granted). Revoke beside the runner's composer (collab.revokeSendAccess) ends both.

import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { v } from "convex/values";
import { checkConversationAccess, isTeamMember } from "./privacy";
import { makePermanent } from "./lib/accessKeys";
import { requestReadAccess } from "./lib/readAccess";
import { canSendProductMessage } from "./pendingMessages";
import { emitNotification, ensureSubscription } from "./notificationRouter";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { hasSessionTagRefs, taggedPeople } from "@codecast/shared/contracts/sessionTags";

const SNIPPET = 160;
type Ctx = { db: any; scheduler?: any };

/** The people the writer may tag: the session's team. A personal session has nobody else to tell. */
async function candidates(ctx: Ctx, conversation: Doc<"conversations">): Promise<Doc<"users">[]> {
  if (!conversation.team_id) return [];
  const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", conversation.team_id)).collect();
  const users = await Promise.all(members.map((m: any) => ctx.db.get(m.user_id) as Promise<Doc<"users"> | null>));
  return users.filter((u): u is Doc<"users"> => !!u);
}

/** Whether a tag reaches them: they can type into it (or, on a hosted session only its owner drives, read it). */
async function reachable(ctx: Ctx, userId: Id<"users">, conversation: Doc<"conversations">): Promise<boolean> {
  if (await canSendProductMessage(ctx as any, userId, conversation)) return true;
  return isHostedAgentType(conversation.agent_type) && (await checkConversationAccess(ctx as any, userId, conversation)) !== "denied";
}

const display = (u: Doc<"users"> | null) => u?.name || u?.github_username || "Someone";
const titleOf = (c: Doc<"conversations">) => c.title?.trim() || "a session";

async function tell(ctx: Ctx, conversation: Doc<"conversations">, actor: Id<"users">, to: Id<"users">, message: string, body?: string): Promise<void> {
  await ensureSubscription(ctx, { user_id: to, entity_type: "conversation", entity_id: String(conversation._id), reason: "mentioned", via: "human" });
  await emitNotification(ctx as any, {
    event_type: "mention",
    actor_user_id: actor,
    entity_type: "conversation",
    entity_id: String(conversation._id),
    conversation_id: conversation._id,
    direct_recipient_id: to,
    message,
    push_subtitle: titleOf(conversation),
    ...(body ? { push_body: body.length > SNIPPET ? `${body.slice(0, SNIPPET - 1)}…` : body } : {}),
  });
}

/** A tagged teammate who cannot see the session waits beside the runner's composer, as a request naming who tagged them. */
// What a tag of someone who cannot see the session did: "asked" the runner
// anew, found it "waiting" (this tagger's request stands), or found it
// "refused" (the runner turned it down or revoked it, which only the runner's
// own tag reopens).
async function askRunner(ctx: Ctx, conversation: Doc<"conversations">, person: Doc<"users">, by: Id<"users">): Promise<"asked" | "waiting" | "refused"> {
  const now = Date.now();
  const row = await ctx.db.query("collab_grants").withIndex("by_conversation_grantee", (q: any) => q.eq("conversation_id", conversation._id).eq("grantee_user_id", person._id)).first();
  const runner = String(by) === String(conversation.user_id);
  if (row?.status === "granted" || (row?.status === "requested" && String(row.tagged_by) === String(by))) return "waiting";
  if (row && row.status !== "requested" && !runner) return "refused";
  if (row) {
    await ctx.db.patch(row._id, { status: "requested", wants: undefined, tagged_by: by, updated_at: now });
    return "asked";
  }
  await ctx.db.insert("collab_grants", {
    conversation_id: conversation._id, grantee_user_id: person._id, owner_user_id: conversation.user_id, status: "requested", tagged_by: by, updated_at: now,
    grantee_name: person.name ?? person.github_username ?? undefined, grantee_image: person.image ?? person.github_avatar_url ?? undefined,
    created_at: now,
  });
  return "asked";
}

/** A person's send from a composer (enqueuePendingMessage): tell whom its typed words tag. */
export async function tagFromSend(ctx: Ctx, conversation: Doc<"conversations">, writerId: Id<"users">, typed: string): Promise<void> {
  if (!hasSessionTagRefs(typed)) return;
  const people = taggedPeople(typed, await candidates(ctx, conversation), String(writerId));
  if (!people.length) return;
  const writer = display(await ctx.db.get(writerId));
  const words = typed.trim().replace(/\s+/g, " ");
  const unseen: Doc<"users">[] = [];
  for (const person of people) {
    if (await reachable(ctx, person._id, conversation)) await tell(ctx, conversation, writerId, person._id, `${writer} tagged you into "${titleOf(conversation)}"`, words);
    else unseen.push(person);
  }
  const asked: Doc<"users">[] = [];
  for (const person of unseen) {
    const outcome = await askRunner(ctx, conversation, person, writerId);
    if (outcome === "asked") asked.push(person);
    // The runner said no to them here; the tagger learns this tag did not reach them.
    if (outcome === "refused") await tell(ctx, conversation, conversation.user_id, writerId, `${display(person)} can't see "${titleOf(conversation)}": ${display(await ctx.db.get(conversation.user_id))} turned down their access`);
  }
  if (asked.length && String(writerId) !== String(conversation.user_id)) {
    const names = asked.map(display).join(", ");
    await tell(ctx, conversation, writerId, conversation.user_id, `${writer} tagged ${names} into "${titleOf(conversation)}", who can't see it yet`);
  }
}

/** Scheduled by the send path (pendingMessageWrites), right after the message is in. */
export const tagSent = internalMutation({
  args: { conversation_id: v.id("conversations"), writer_id: v.id("users"), typed: v.string() },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (conversation) await tagFromSend(ctx, conversation, args.writer_id, args.typed);
  },
});

/** The runner's confirmed bring-in: the session to read and to send into, for teammates on its team. */
export async function bringInCore(
  ctx: Ctx,
  runnerId: Id<"users">,
  args: { conversation_id: string; user_ids: string[] },
): Promise<{ brought: Array<{ id: string; name: string }> } | { error: string }> {
  const id = ctx.db.normalizeId("conversations", args.conversation_id);
  const conversation: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
  if (!conversation) return { error: "This session could not be found" };
  if (String(conversation.user_id) !== String(runnerId)) return { error: "Only the person running this session can bring people in" };
  if (!conversation.team_id) return { error: "A personal session has no team to bring anyone into" };
  const runner = display(await ctx.db.get(runnerId));
  const brought: Array<{ id: string; name: string }> = [];
  const now = Date.now();
  for (const raw of args.user_ids) {
    const userId = ctx.db.normalizeId("users", raw);
    const person: Doc<"users"> | null = userId ? await ctx.db.get(userId) : null;
    if (!person || !(await isTeamMember(ctx as any, person._id, conversation.team_id))) continue;
    // The read grant is the bring-in's own, so Revoke ends it: one a comment mention made is taken over.
    const read = await ctx.db.query("conversation_read_grants").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", conversation._id).eq("user_id", person._id)).first();
    if (read) await ctx.db.patch(read._id, { source: "bring_in", granted_by: runnerId });
    else await ctx.db.insert("conversation_read_grants", { conversation_id: conversation._id, user_id: person._id, granted_by: runnerId, source: "bring_in", created_at: now });
    if (String(person._id) !== String(runnerId)) await makePermanent(ctx, conversation._id, "teammate");
    const send = await ctx.db.query("collab_grants").withIndex("by_conversation_grantee", (q: any) => q.eq("conversation_id", conversation._id).eq("grantee_user_id", person._id)).first();
    if (send) await ctx.db.patch(send._id, { status: "granted", wants: undefined, updated_at: now });
    else await ctx.db.insert("collab_grants", {
      conversation_id: conversation._id, grantee_user_id: person._id, owner_user_id: conversation.user_id,
      grantee_name: person.name ?? person.github_username ?? undefined, grantee_image: person.image ?? person.github_avatar_url ?? undefined,
      status: "granted", created_at: now, updated_at: now,
    });
    await tell(ctx, conversation, runnerId, person._id, `${runner} brought you into "${titleOf(conversation)}"`);
    brought.push({ id: String(person._id), name: display(person) });
  }
  return { brought };
}

/** The dispatch side effect (dispatch.ts). A refusal is returned, not thrown: the outbox would redrive a throw forever. */
export const SESSION_TAG_SIDE_EFFECTS: Record<string, (ctx: any, userId: Id<"users">, args: any) => Promise<unknown>> = {
  requestReadAccess,
  bringIntoSession: async (ctx, userId, [conversationId, userIds]: [string, string[]]) =>
    bringInCore(ctx, userId, { conversation_id: conversationId, user_ids: Array.isArray(userIds) ? userIds.map(String) : [] }),
};
