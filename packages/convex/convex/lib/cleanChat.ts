// Clean chat on an ordinary session (conversations.clean_chat): its owner reads
// the thread as a chat of their messages and what the agent said with
// `cast say`, and the agent is told to talk that way. A standing agent's
// thread has the same switch on its seat (anchors.setCleanChat), where the
// instruction is part of its opening.
import { agentRunsCast, cleanChatNote, SAY_GUIDANCE, SESSION_SAY_GUIDANCE } from "@codecast/shared/contracts/cleanChat";
import type { Id } from "../_generated/dataModel";
import { insertEnqueuedPendingMessage } from "../pendingMessageWrites";
import { SYSTEM_SENDER } from "../sendAttribution";
import { isSessionOwner } from "../sessionOwners";

const NOTE_PREFIX = "clean-chat:";

/**
 * Turn a session's clean chat on or off. The thread follows at once. The agent
 * learns it from a note held for its next turn, so the switch never starts a
 * turn. A note still held gives way to this one. It says nothing of what the
 * agent knows, since a start or a compaction reads the mode too (talkContextOf).
 */
export async function performSetSessionCleanChat(ctx: any, userId: Id<"users">, conversationId: Id<"conversations">, on: boolean): Promise<void> {
  const conv = await ctx.db.get(conversationId);
  if (!conv) throw new Error("Conversation not found");
  if (String(conv.user_id) !== String(userId) && !(await isSessionOwner(ctx, conv._id, userId))) {
    throw new Error("Only the session's owner can change how its agent talks");
  }
  if (conv.anchor_id) throw new Error("A standing agent's clean chat is set on its own page");
  if (!agentRunsCast(conv)) throw new Error("This agent cannot run cast say");
  if (!!conv.clean_chat === on) return;
  await ctx.db.patch(conv._id, { clean_chat: on });

  const held: any[] = await ctx.db.query("pending_messages")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "held")).collect();
  const now = Date.now();
  for (const row of held) if (row.client_id?.startsWith(NOTE_PREFIX)) await ctx.db.patch(row._id, { status: "cancelled", cancelled_at: now });
  await insertEnqueuedPendingMessage(ctx, {
    conversationId: conv._id,
    fromUserId: conv.user_id,
    ownerUserId: conv.user_id,
    content: cleanChatNote(on, SYSTEM_SENDER),
    clientId: `${NOTE_PREFIX}${on ? "on" : "off"}:${now}`,
    createdAt: now,
    held: true,
  });
}

/** What a fork keeps of its source's clean chat: a fork of your own session reads as that one does, and a fork of someone else's does not take on a view its owner never chose. */
export function cleanChatCarry(source: { user_id: unknown; clean_chat?: boolean }, forkerId: unknown): { clean_chat?: boolean } {
  return source.clean_chat && String(source.user_id) === String(forkerId) ? { clean_chat: true } : {};
}

/** How a session talks to its person, for its start and after compaction (org.where talk_context); undefined when it talks in its replies. */
export async function talkContextOf(ctx: { db: any }, conv: any): Promise<string | undefined> {
  if (!conv) return undefined;
  const seat = conv.anchor_id ? await ctx.db.get(conv.anchor_id) : null;
  if (!(seat ? seat.clean_chat : conv.clean_chat)) return undefined;
  return `<clean-chat>\n${seat ? SAY_GUIDANCE : SESSION_SAY_GUIDANCE}\n</clean-chat>`;
}
