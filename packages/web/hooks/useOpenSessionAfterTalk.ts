import { useCallback, useContext } from "react";
import { DecisionHomeSessionContext } from "../lib/decisionHomeSession";
import { requestThreadView } from "../lib/decisionOpenRegistry";
import { putSessionInInbox } from "../lib/putSessionInInbox";
import { useOpenSession } from "./useOpenSession";

/** The person talked to the session from one of its decision cards: put it in
 *  their inbox and open it at its tail (where the just-sent message sits), any
 *  decision sheet on it folded so the thread shows. A card in the session's own
 *  pane has it on screen already, so nothing opens and no sheet folds. */
export function useOpenSessionAfterTalk(): (conversationId: string | undefined) => void {
  const openSession = useOpenSession();
  const home = useContext(DecisionHomeSessionContext);
  return useCallback((conversationId: string | undefined) => {
    if (!conversationId) return;
    putSessionInInbox(conversationId);
    if (conversationId === home) return;
    requestThreadView(conversationId);
    openSession(conversationId);
  }, [openSession, home]);
}
