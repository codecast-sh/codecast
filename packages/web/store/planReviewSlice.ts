// A plan under review in the store (lib/planReviewNotes, convex lib/planReviewFlow): its notes kept on the server as they
// are written, the server's notes brought into the batch, and the answer to its card painted before the server has it.
// Spread into the store (inboxStore).
import { afterCommit } from "@platform/engine";
import { action, asyncAction, sync } from "./mutativeMiddleware";
import { answerRoute, isAgentDrivenTab } from "../lib/desktopHandoff";
import { mirrorQuoteBatch, refileComments } from "../lib/quoteDraftWire";
import { hydratePlanBatch, paintPlanAnswer, type PlanNoteRow, type PlanNoteWire, type PlanReviewActions } from "../lib/planReviewNotes";

export function createPlanReviewSlice(get: () => any): PlanReviewActions {
  return {
    savePlanNotes: action(function (this: any, _planId: string, _drafts: PlanNoteWire[]) {}) as PlanReviewActions["savePlanNotes"],
    removePlanNotes: action(function (this: any, _clientIds: string[]) {}) as PlanReviewActions["removePlanNotes"],
    moveReviewComments: sync(function (this: any, conversationId: string, from: string, to: string) {
      const ids = refileComments(this.reviewComments[conversationId], from, to);
      if (ids.length) afterCommit(() => mirrorQuoteBatch(get(), conversationId, ids));
    }) as PlanReviewActions["moveReviewComments"],
    hydratePlanNotes: sync(function (this: any, key: string, notes: PlanNoteRow[], me: string) {
      hydratePlanBatch(this, key, notes, me, this.reviewEditingId);
    }) as PlanReviewActions["hydratePlanNotes"],
    answerPlanReview: asyncAction(function (this: any, decisionId: string, verdict: "approve" | "changes", _hash: string, _notes: PlanNoteWire[], _key: string) {
      // The route the press was made on goes with it as its result, so a press that waits in the outbox keeps the fact of the moment it was made (convex lib/answerRoute.ts).
      paintPlanAnswer(this, decisionId, verdict, isAgentDrivenTab() ? String(this.currentUser?._id ?? "") : undefined);
      return answerRoute();
    }) as unknown as PlanReviewActions["answerPlanReview"],
    unpaintPlanAnswer: sync(function (this: any, decisionId: string, landed?: boolean) {
      // Once the server has answered the call, a paint whose lock is gone was replaced by the server's own row: nothing to take off.
      if (!landed || this.pending[`sessionDecisions:${decisionId}:status`]) paintPlanAnswer(this, decisionId, null);
    }) as PlanReviewActions["unpaintPlanAnswer"],
  };
}
