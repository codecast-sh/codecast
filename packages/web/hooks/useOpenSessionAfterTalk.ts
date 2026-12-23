import { useCallback } from "react";
import { requestThreadView } from "../lib/decisionOpenRegistry";
import { putSessionInInbox } from "../lib/putSessionInInbox";
import { useOpenSession } from "./useOpenSession";

export { putSessionInInbox };

/** Put the session in the viewer's inbox, fold any decision sheet on it so the
 *  thread shows, and open it at its tail (where the just-sent message sits). */
export function useOpenSessionAfterTalk(): (conversationId: string | undefined) => void {
  const openSession = useOpenSession();
  return useCallback((conversationId: string | undefined) => {
    if (!conversationId) return;
    putSessionInInbox(conversationId);
    requestThreadView(conversationId);
    openSession(conversationId);
  }, [openSession]);
}
