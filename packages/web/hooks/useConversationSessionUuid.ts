import { useInboxStore } from "../store/inboxStore";

/** The agent session's uuid for a conversation, from whichever row holds it:
 *  the meta row once the session has been opened, the inbox row before that.
 *  A browser pane's route carries it (`s=`) so the pane can reach a loopback
 *  address on the machine serving that session, and so the desktop's native
 *  view knows which session may drive it (lib/browserPane.ts). */
export function useConversationSessionUuid(conversationId: string | undefined): string | undefined {
  return useInboxStore((s) => {
    if (!conversationId) return undefined;
    const row: any = s.conversations[conversationId] ?? s.sessions[conversationId];
    return typeof row?.session_id === "string" && row.session_id ? row.session_id : undefined;
  });
}
