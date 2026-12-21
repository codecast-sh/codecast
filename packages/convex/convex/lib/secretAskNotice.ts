// The notification a Vault ask sends (`cast vault request`, a first ask or a
// renewal): the people the asking session answers to hear it waits on the
// Vault, with a link to the secret.
import { emitNotification } from "../notificationRouter";
import { peopleFor } from "../sessionDecisions";

/** The people an asking session answers to hear that it waits on the Vault. */
export async function notifyAsked(ctx: any, row: { short_id: string }, conversation: any, message: string) {
  await emitNotification(ctx as any, {
    event_type: "permission_request",
    // No actor: the asker is usually the person's own agent, and the
    // router skips the actor, which would skip the one person to tell.
    actor_name: conversation.title || "An agent",
    entity_type: "conversation",
    entity_id: String(conversation._id),
    conversation_id: conversation._id,
    message,
    link: `/vault?s=${row.short_id}`,
    recipient_ids: await peopleFor(ctx, conversation),
  });
}
