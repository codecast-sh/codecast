// Bring a message the person sent back into its session's composer, to correct
// it and send it again, instead of selecting it out of the transcript, copying
// and pasting it. Offered on every sent message (its hover toolbar and its
// right-click menu) and from an empty composer with Mod+↑ (the last one sent).
//
// The text rides the composer's one-shot seed as text to continue
// (lib/composerPrefill `add`), so a draft already in the composer is kept and
// the recalled text goes under it. A message that has not reached the session
// yet is withdrawn through the same path the Cancel action uses, so the
// corrected resend is the only version the agent gets; a delivered one stays
// in the transcript as it is.
import { stripMentionContext } from "@codecast/shared/contracts";
import { toast } from "sonner";
import { useInboxStore, type UserMessage } from "../store/inboxStore";
import { cancelPendingSend } from "./cancelPendingSend";

export type PendingRef = { messageId?: string; clientId?: string };

export function recallSentMessage(conversationId: string, content: string, withdraw?: PendingRef | null): void {
  const text = stripMentionContext(content);
  if (!text.trim()) return;
  useInboxStore.getState().setComposerPrefill({ convId: conversationId, fill: "", add: text });
  if (!withdraw) return;
  cancelPendingSend(conversationId, withdraw, null).then(
    (status) => { if (status === "delivered" || status === "injected") toast.info("That message already reached the session, so it stays in the transcript"); },
    (err) => toast.error(err instanceof Error ? err.message : "Couldn't take the message back"),
  );
}

type PendingRow = { _clientId?: string; role?: string; content?: string };

/** The newest message this viewer sent in the conversation: a send still on
 *  its way first (with the ref that withdraws it), else the newest prompt in
 *  the message navigator's list written by them. Null when there is none. */
export function lastSentMessage(
  pending: readonly PendingRow[] | undefined,
  sent: readonly UserMessage[] | undefined,
  viewerId: string | null | undefined,
): { content: string; withdraw: PendingRef | null } | null {
  for (let i = (pending?.length ?? 0) - 1; i >= 0; i--) {
    const m = pending![i];
    // No client id marks an interrupt or other control line, never typed text.
    if (m.role === "user" && m._clientId && m.content?.trim()) return { content: m.content, withdraw: { clientId: m._clientId } };
  }
  for (let i = (sent?.length ?? 0) - 1; i >= 0; i--) {
    const m = sent![i];
    if (m.content?.trim() && (!m.from_user_id || m.from_user_id === viewerId)) return { content: m.content, withdraw: null };
  }
  return null;
}
