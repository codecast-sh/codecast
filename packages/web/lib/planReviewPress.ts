// The press on a plan's card (Approve, Request changes), around the store's answer. Pure of React.
//
// A press carries the notes of the window and sends them in one mutation (convex answerPlanReview). So that a note cannot
// be edited between the press and its answer, the press takes them out of the rail in the same paint, and anything but a
// settled answer puts them back, as written: a refusal, a press another device won, a press that did not go through.
// Edits that still reach a note already sent become a note of its own on the server, so nothing typed is dropped.

import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { planNoteTaken } from "@codecast/shared/contracts/planReview";
import { planAnswerRefusal } from "./planReview";
import { carriedNotes } from "./planReviewNotes";
import type { PendingComment } from "./quoteFormat";

export type PlanPressNotice = { kind: "superseded"; round?: number } | { kind: "gone" } | { kind: "stale" } | { kind: "none" } | { kind: "failed" } | { kind: "full"; count: number } | { kind: "not_taken"; count: number };

/** The batch's text notes: what the press carries. A picture or a page pin is never a plan note. */
export const planTextNotes = (list: PendingComment[] | undefined): PendingComment[] => (list ?? []).filter((c) => !c.image && !c.page && !c.proposal);

/** How many of them the server would take (a quote or words), which is what Request changes needs. */
export const planSendableCount = (list: PendingComment[] | undefined): number => planTextNotes(list).filter(planNoteTaken).length;

/** Press a card. Null when it went (or waits in the outbox), else what to tell the person. */
export async function pressPlanCard(o: { decisionId: string; verdict: "approve" | "changes"; hash: string; key: string; round: number }): Promise<PlanPressNotice | null> {
  const store = useInboxStore.getState();
  const taken = planTextNotes(store.reviewComments[o.key]);
  if (o.verdict === "changes" && !taken.some(planNoteTaken)) return { kind: "none" };
  const notes = carriedNotes(taken, o.round);
  // Out of the rail in this paint (the server keeps its copies: sent = true drops no record), and back unless the press settles.
  for (const c of taken) store.removeReviewComment(o.key, c.id, true);
  const putBack = () => { for (const c of taken) useInboxStore.getState().addReviewComment(o.key, c); };
  try {
    const result = await store.answerPlanReview(o.decisionId, o.verdict, o.hash, notes);
    const refusal = planAnswerRefusal(result);
    if (refusal) {
      useInboxStore.getState().unpaintPlanAnswer(o.decisionId);
      putBack();
      return refusal.refused === "superseded" ? { kind: "superseded", round: refusal.round } : refusal.refused === "gone" ? { kind: "gone" } : refusal.refused === "no_notes" ? { kind: "none" } : refusal.refused === "too_many" ? { kind: "full", count: refusal.count ?? 1 } : refusal.refused === "not_taken" ? { kind: "not_taken", count: refusal.count ?? 1 } : { kind: "stale" };
    }
    // Another device's press won: its answer stands and the notes it did not carry are still this person's.
    if (!(result as { ok?: boolean } | null)?.ok) putBack();
    return null;
  } catch (error) {
    // A press that is still on its way (parked, queued for a retry) carries its notes in its own arguments, and the server
    // keeps its copies of them: nothing is lost, and the notes leave the rail when it lands. Only a press that will never
    // land gives them back.
    if (!isRefusedDispatchError(error)) return null;
    putBack();
    useInboxStore.getState().unpaintPlanAnswer(o.decisionId);
    return { kind: "failed" };
  }
}
