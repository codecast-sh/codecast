// A decision's team thread (convex decisionThread.ts): the comment write. No surface draws the thread; a decision links to the
// session that owns it instead (components/decisions/DecisionDiscussion.tsx).
import { useInboxStore } from "../store/inboxStore";
import { settleEchoedSend } from "./decisionDiscussion";

/** Send a comment: it paints at once, and a refusal takes the stub back and resolves with the reason. */
export async function sendDecisionComment(decisionId: string, text: string, clientId: string, parentId?: string): Promise<string | null> {
  return settleEchoedSend(
    useInboxStore.getState().commentOnDecision(decisionId, text, clientId, parentId),
    () => useInboxStore.getState().dropDecisionComment(clientId),
  );
}
