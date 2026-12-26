import { useCallback, useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { localOnlyNotes, planNoteWire, saveInChunks, type PlanNoteRow } from "../lib/planReviewNotes";
import { usePlanDetail } from "./useSyncPlans";
import { planReviewOf, planReviewSig, type PlanReviewView } from "../lib/planReview";

const api = _api as any;

/**
 * Feeder for a plan's page: its review cards, every round, into the decisions' home (sessionDecisions), and the
 * viewer's own notes into the review rail's batch (lib/planReviewNotes). The query answers null for a person who
 * cannot read the plan's session, and the store then drops this plan's cached round texts and sent notes (the
 * Changes view's collections) and leaves the cards as they were. useQueryNoThrow because the review only
 * enriches the page: a server from before plan rounds leaves the plan page as it was.
 */
export function useSyncPlanReview(planId: string | undefined, docId: string | undefined): void {
  const { data } = useQueryNoThrow(api.reviewNotes.planReviewState, planId ? { plan_id: planId } : "skip");
  const syncTable = useInboxStore((s) => s.syncTable);
  useConvexSync(data, useCallback((result: { decisions: SessionDecisionItem[]; notes: PlanNoteRow[] } | null) => {
    if (!planId) return;
    const mine = (r: { plan_id?: unknown }) => String(r.plan_id) === planId;
    if (!result) {
      // The server will not show this person the plan's rounds (no access now): what the window cached of them goes too.
      const held = useInboxStore.getState() as any;
      for (const key of ["planRounds", "planSentNotes"]) {
        const gone = Object.values(held[key] ?? {}).filter((r) => mine(r as any)).map((r: any) => String(r._id));
        if (gone.length) held.dropRows(key, gone);
      }
      return;
    }
    syncTable("sessionDecisions", result.decisions, { isDelta: true, pruneAbsentScope: (r: SessionDecisionItem) => r.in_queue === false && String(r.plan_review?.plan_id) === planId });
    const state = useInboxStore.getState();
    const me = String(state.currentUser?._id ?? "");
    // The person's own notes already sent: the Changes view shows them beside their blocks, and never in the rail.
    if (me) {
      const sent = result.notes.filter((n) => String(n.author_id) === me && n.sent_at !== undefined).map((n) => ({ _id: n.client_id, plan_id: planId, round: n.round, quote: n.quote, body: n.body, block_index: n.block_index, created_at: n.created_at, sent_at: n.sent_at }));
      syncTable("planSentNotes", sent, { isDelta: true, pruneAbsentScope: mine });
    }
    if (!docId || !me) return;
    const key = `doc:${docId}`;
    const upload = localOnlyNotes(state.reviewComments[key], result.notes);
    state.hydratePlanNotes(key, result.notes, me);
    // Notes written before the review began, or with no connection: the server has them from here.
    const round = planReviewOf(Object.values(state.sessionDecisions) as any, planId)?.round;
    if (upload.length && round) saveInChunks(state, planId, upload.map((c) => planNoteWire(c, round)));
  }, [syncTable, planId, docId]));
}

/** The plan's newest review card as the store holds it: what the bar and the page read. */
export function usePlanReview(planId: string | undefined): PlanReviewView | null {
  // A signature of this plan's own cards, never the whole collection: another decision's change wakes nothing here.
  const sig = useInboxStore((s) => (planId ? planReviewSig(s.sessionDecisions as any, planId) : ""));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (planId && sig ? planReviewOf(Object.values(useInboxStore.getState().sessionDecisions) as any, planId) : null), [sig, planId]);
}

/**
 * A plan's document on the docs page, the way the plan's own page reads it: the review (feeder and card), and while one
 * exists the plan's page row, whose round text and hash are the pair a press names (webGet doc_round_hash with doc_content).
 * The page then draws the same bar as the plan page, so the notes written there are answered there and never go out as a message.
 */
export function usePlanDocReview(planId: string | undefined, docId: string | undefined): { review: PlanReviewView | null; shownHash: string | undefined; roundText: string | undefined } {
  useSyncPlanReview(planId, docId);
  const review = usePlanReview(planId);
  const plan = usePlanDetail(review ? planId : undefined);
  return { review, shownHash: plan?.doc_round_hash ?? undefined, roundText: plan?.doc_content ?? undefined };
}
