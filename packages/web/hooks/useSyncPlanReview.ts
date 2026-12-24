import { useCallback, useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { localOnlyNotes, planNoteWire, type PlanNoteRow } from "../lib/planReviewNotes";
import { planReviewOf, type PlanReviewView } from "../lib/planReview";

const api = _api as any;

/**
 * Feeder for a plan's page: its review cards, every round, into the decisions' home (sessionDecisions), and the
 * viewer's own notes into the review rail's batch (lib/planReviewNotes). The query answers null for a person who
 * cannot read the plan's session, and the store then keeps what it held. useQueryNoThrow because the review only
 * enriches the page: a server from before plan rounds leaves the plan page as it was.
 */
export function useSyncPlanReview(planId: string | undefined, docId: string | undefined): void {
  const { data } = useQueryNoThrow(api.reviewNotes.planReviewState, planId ? { plan_id: planId } : "skip");
  const syncTable = useInboxStore((s) => s.syncTable);
  useConvexSync(data, useCallback((result: { decisions: SessionDecisionItem[]; notes: PlanNoteRow[] } | null) => {
    if (!result || !planId) return;
    syncTable("sessionDecisions", result.decisions, { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.in_queue === false && String(r.plan_review?.plan_id) === planId });
    const state = useInboxStore.getState();
    const me = String(state.currentUser?._id ?? "");
    if (!docId || !me) return;
    const key = `doc:${docId}`;
    const upload = localOnlyNotes(state.reviewComments[key], result.notes);
    state.hydratePlanNotes(key, result.notes, me);
    // Notes written before the review began, or with no connection: the server has them from here.
    const round = planReviewOf(Object.values(state.sessionDecisions) as any, planId)?.round;
    if (upload.length && round) state.savePlanNotes(planId, upload.map((c) => planNoteWire(c, round)));
  }, [syncTable, planId, docId]));
}

/** The plan's newest review card as the store holds it: what the bar and the page read. */
export function usePlanReview(planId: string | undefined): PlanReviewView | null {
  const rows = useInboxStore((s) => s.sessionDecisions);
  return useMemo(() => (planId ? planReviewOf(Object.values(rows) as any, planId) : null), [rows, planId]);
}
