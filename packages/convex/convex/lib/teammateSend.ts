// A person's composer send into a session someone else runs: under whose name it
// is stored, and whether it waits for an owner who is in the session.
import { formatUserMessage, isPollResponsePayload, isUserMessage, parseDecisionAnswer } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { checkConversationAccess } from "../privacy";
import { composerSendContent } from "../sendAttribution";
import { steeringOwnerFor, suggestedSends, suggestFromTeammate } from "../teamSuggestions";
import { publicPersonName } from "./personNaming";

/**
 * What a composer send stores (composerSendContent), under the sender's name
 * when the session is someone else's: unwrapped text reads to the agent as its
 * own user's words, and a leading slash runs as that user's command. A press
 * on a card (a poll payload, a decision's answer) is a payload the daemon
 * parses, and a joint turn already names its authors, so those stay as they are.
 */
export async function personSendContent(ctx: { db: any }, conversation: any, userId: Id<"users">, content: string): Promise<string> {
  const stored = await composerSendContent(ctx, conversation._id, userId, content);
  if (!content.trim() || isPollResponsePayload(content) || parseDecisionAnswer(content) || isUserMessage(stored)) return stored;
  if ((await checkConversationAccess(ctx, userId, conversation)) === "owner") return stored;
  return formatUserMessage(publicPersonName(await ctx.db.get(userId)) ?? "a teammate", content);
}

/**
 * A composer send into a session whose owner is in it: the words wait as a
 * suggestion for them (teamSuggestions.ts) instead of being queued. Null means
 * the send goes in the ordinary way. Every composer rail asks this, at send
 * time: a window's own roster can be loading, or behind. A replay of a send
 * already decided keeps that decision, whoever is in the session by then. A
 * press on a card is an answer, not a message, and is never held. Throws, with
 * nothing written, when the words cannot wait (a picture, too many waiting).
 */
export async function parkForAttendingOwner(
  ctx: { db: any },
  conversation: any,
  userId: Id<"users">,
  send: { content: string; clientId?: string; images?: readonly unknown[] },
): Promise<{ suggestion_id: Id<"guest_suggestions"> } | null> {
  if (String(conversation.user_id) === String(userId) || isPollResponsePayload(send.content) || parseDecisionAnswer(send.content)) return null;
  if ((await checkConversationAccess(ctx, userId, conversation)) !== "team") return null;
  if (send.clientId) {
    const parked = (await suggestedSends(ctx, userId, conversation._id, [send.clientId])).get(send.clientId);
    if (parked) return { suggestion_id: parked };
    for (const table of ["pending_messages", "messages"]) {
      const sent = await ctx.db.query(table)
        .withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", conversation._id).eq("client_id", send.clientId))
        .first();
      if (sent) return null;
    }
  }
  const sender = await ctx.db.get(userId);
  if (!sender || sender.is_bot) return null;
  const owner = await steeringOwnerFor(ctx, conversation, userId, Date.now());
  if (!owner) return null;
  if (send.images?.length) {
    throw new Error("The owner is in this session, so your message waits for them, and what waits holds words only. Remove the picture, or try again once they have left");
  }
  return { suggestion_id: await suggestFromTeammate(ctx, conversation, sender, owner, send.content, send.clientId) };
}
