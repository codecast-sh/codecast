// The hot half of relaying a session's reply into a decision thread
// (decisionThread.relayDecisionReply). Every assistant message passes here, and
// almost none answers a decision, so the check stays a leaf and the relay
// itself, with the decisions modules behind it, runs through an internal ref
// only when a thread is waiting on this session.
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

export async function relayDecisionReplyIfAsked(
  ctx: { db: any; runMutation: (ref: any, args: any) => Promise<any> },
  conversationId: Id<"conversations">,
  message: { _id: Id<"messages">; content?: string; timestamp: number; subtype?: string },
): Promise<void> {
  if (!message.content?.trim() || message.subtype) return;
  const waiting: Array<{ created_at: number; decision_id?: unknown }> = await ctx.db
    .query("review_comments")
    .withIndex("by_decision_waiting", (q: any) => q.eq("decision_session_id", conversationId).eq("decision_waiting", true))
    .take(20);
  if (!waiting.some((c) => c.created_at <= message.timestamp && c.decision_id)) return;
  await ctx.runMutation(internal.decisionThread.relayDecisionReplyFor, {
    conversation_id: conversationId,
    message: { _id: message._id, content: message.content, timestamp: message.timestamp },
  });
}
