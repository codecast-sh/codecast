// Who may answer a decision from its document copy, and the draft step that
// makes that copy the viewer's queue row (inboxStore's answerDecision and the
// change card's Ship both adopt before they answer).
import type { DecisionDetailItem, SessionDecisionItem } from "./inboxStore";

/**
 * Anyone the server let read the decision may answer it (sessionDecisions
 * userMayRead); when it is held by somebody else, the page warns and the
 * server tells its people who answered for them.
 */
export function mayAnswerFromDocument(detail: DecisionDetailItem, meId: string): boolean {
  return !!meId && !!detail;
}

/** Answering would act for somebody else: a role holds it, or the viewer is not one of its people. */
export function answersForOthers(detail: DecisionDetailItem, meId: string): boolean {
  return detail.decision.holder?.kind === "role" || !detail.asked_users.some((u) => u._id === meId);
}

type DecisionDraft = { sessionDecisions: Record<string, SessionDecisionItem>; decisionDetails: Record<string, DecisionDetailItem>; currentUser?: { _id?: unknown } | null };

/** A decision's document copy becomes its row when the viewer may answer it and holds no queue row (adoptDecision). */
export function adoptDecisionDraft(draft: DecisionDraft, decisionId: string): void {
  const detail = draft.decisionDetails[decisionId];
  if (draft.sessionDecisions[decisionId] || !detail || !mayAnswerFromDocument(detail, String(draft.currentUser?._id ?? ""))) return;
  draft.sessionDecisions[decisionId] = { ...detail.decision };
}
