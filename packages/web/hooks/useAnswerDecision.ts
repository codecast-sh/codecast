// Answering a decision from a card away from its session, whichever surface draws it. A row outside the viewer's queue
// (asked of somebody else, read by id) becomes a store row first: the answer is a patch on a row that exists.
import { useCallback } from "react";
import { isOwnWordsTalk } from "../lib/decisionAnswer";
import { useInboxStore, type DecisionAnswerInput, type SessionDecisionItem } from "../store/inboxStore";
import { useOpenSessionAfterTalk } from "./useOpenSessionAfterTalk";

export function useAnswerDecision(decision: SessionDecisionItem): (input: DecisionAnswerInput) => void {
  const openAfterTalk = useOpenSessionAfterTalk();
  return useCallback((input: DecisionAnswerInput) => {
    const store = useInboxStore.getState();
    store.adoptDecision(decision._id);
    store.answerDecision(decision._id, input);
    if (isOwnWordsTalk(decision, input)) openAfterTalk(decision.conversation_id);
  }, [decision, openAfterTalk]);
}
