import { useCallback, useContext } from "react";
import { DecisionHomeSessionContext } from "../lib/decisionHomeSession";
import { requestThreadView } from "../lib/decisionOpenRegistry";
import { putSessionInInbox } from "../lib/putSessionInInbox";
import { DecisionStepperContext } from "./useDecisionQueue";
import { useOpenSession } from "./useOpenSession";

/** The person talked to the session from one of its decision cards: put it in
 *  their inbox and open it at its tail (where the just-sent message sits), any
 *  decision sheet on it folded so the thread shows. A card in the session's own
 *  pane has it on screen already, so nothing opens and no sheet folds, unless a
 *  queue is walking the pane from decision to decision. Returns whether it
 *  opened the session; when it did not, the card moves on as after a pick. */
export function useOpenSessionAfterTalk(): (conversationId: string | undefined) => boolean {
  const openSession = useOpenSession();
  const home = useContext(DecisionHomeSessionContext);
  const stepped = useContext(DecisionStepperContext) !== null;
  return useCallback((conversationId: string | undefined) => {
    if (!conversationId) return false;
    putSessionInInbox(conversationId);
    if (conversationId === home && !stepped) return false;
    requestThreadView(conversationId);
    openSession(conversationId);
    return true;
  }, [openSession, home, stepped]);
}
