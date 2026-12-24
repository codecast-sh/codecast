// The words kept in a late answer's row, sent again as an ordinary message. Shared
// by the web block and the phone's rail.
//
// The message is named after the row (its session and time), so every window and
// device agrees on whether the words went, and a second press anywhere is the same
// message to the server (it keeps one per client id).
import { useInboxStore, viewerCommandsSession } from "../store/inboxStore";

const resendId = (timestamp: number) => `late-answer_${timestamp}`;

/** `offered`: there are words, and the viewer may command the session. `sent`: they are in the conversation, or on their way. */
export function useLateAnswerResend(notes: string, conversationId: string | undefined, timestamp: number | undefined): { offered: boolean; sent: boolean; send: () => void } {
  const can = useInboxStore((s) => !!conversationId && viewerCommandsSession(s.conversations[conversationId] ?? s.sessions[conversationId], s.currentUser?._id));
  const clientId = timestamp ? resendId(timestamp) : undefined;
  const sent = useInboxStore((s) => !!conversationId && !!clientId && (
    !!s.pendingMessages[conversationId]?.some((m) => m._clientId === clientId)
    || !!s.messages[conversationId]?.some((m) => m.client_id === clientId)
  ));
  const send = () => {
    if (!conversationId || !clientId || sent) return;
    const s = useInboxStore.getState();
    s.sendMessage(conversationId, notes, undefined, s.addOptimisticMessage(conversationId, notes, undefined, clientId));
  };
  return { offered: !!notes && !!clientId && can, sent, send };
}
