// The light half of a person wait: its ask's shape and the day its card has
// to be answered in. A leaf, so lib/waitingOn (on every pin) does not load
// lib/personWait and the decisions system behind it.
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

export const PERSON_WAIT_ESCALATE_MS = 24 * 60 * 60 * 1000;

export type PersonAsk = { question: string; options: Array<{ label: string; description?: string }> };

/** Start the day the card has to be answered in, from when it was raised. */
export async function armEscalation(ctx: { db: any; scheduler: any }, conversationId: Id<"conversations">, decisionId: Id<"session_decisions">): Promise<void> {
  const card: { created_at: number } | null = await ctx.db.get(decisionId);
  if (!card) return;
  await ctx.scheduler.runAfter(PERSON_WAIT_ESCALATE_MS, internal.waitingOn.escalatePersonWait, {
    conversation_id: conversationId,
    decision_id: decisionId,
    raised_at: card.created_at,
  });
}
