// The press on a plan's card (Approve, Request changes), around the store's answer. Pure of React.
//
// A press carries the notes of the window and sends them in one mutation (convex answerPlanReview). So that a note cannot
// be edited between the press and its answer, the press takes them out of the rail in the same paint, and anything but a
// settled answer puts them back, as written: a refusal, a press another device won, a press that did not go through. That
// holds for a press sent from the outbox long after it was made, so it is done where every send passes (settlePlanPress).
// Edits that still reach a note already sent become a note of its own on the server, so nothing typed is dropped.

import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { planNoteTaken, planNoteTooLong } from "@codecast/shared/contracts/planReview";
import { planAnswerRefusal } from "./planReview";
import { carriedNotes, noteOfWire, type PlanNoteWire } from "./planReviewNotes";
import type { PendingComment } from "./quoteFormat";

export type PlanPressNotice = { kind: "superseded"; round?: number } | { kind: "gone" } | { kind: "stale" } | { kind: "none" } | { kind: "failed" } | { kind: "full"; count: number } | { kind: "not_taken"; count: number };

/** The batch's text notes: what the press carries. A picture or a page pin is never a plan note. */
export const planTextNotes = (list: PendingComment[] | undefined): PendingComment[] => (list ?? []).filter((c) => !c.image && !c.page && !c.proposal);

/** How many of them are past what the server holds (a note's words or quote too long): the press names them and waits, as the server would refuse it. */
export const planTooLongCount = (list: PendingComment[] | undefined): number => planTextNotes(list).filter((c) => planNoteTooLong({ client_id: c.id, quote: c.quote, body: c.body })).length;

/** How many of them the server would take (a quote or words), which is what Request changes needs. */
export const planSendableCount = (list: PendingComment[] | undefined): number => planTextNotes(list).filter(planNoteTaken).length;

/** The presses whose bar still waits for the answer, by card: it tells the person itself. */
const awaited = new Set<string>();

/**
 * The server's word on a press, wherever the send came from: the press itself, or the outbox a while later, when no bar
 * waits for it (lib/dispatchBinding calls this for every send). Anything but a settled answer takes the paint off and puts
 * the notes the press carried back in the rail, from its own arguments. A press nobody waits for is told to the person by
 * the one line for a refused write, worded by what the card is now (the server's status): the answer on record is the one pressed
 * (its reply was lost) says nothing, a review taken back or dismissed says so, and any other answer was given on another device first. `landed` is false for a call that threw. Safe to run twice: a note the rail holds is not added again.
 */
export function settlePlanPress(args: unknown, result: unknown, landed = true): void {
  if (!Array.isArray(args) || typeof args[0] !== "string") return;
  const [decisionId, verdict, , notes, key] = args as [string, unknown, unknown, PlanNoteWire[] | undefined, unknown];
  const said = (result ?? {}) as { ok?: boolean; error?: string; refused?: string; already_resolved?: boolean; status?: string; answer_index?: number; sent?: string[] };
  if (said.ok) return;
  // The card was settled before this press arrived: what to say follows what it was settled as (the server's status).
  const same = said.already_resolved && said.status === "answered" && said.answer_index === (verdict === "approve" ? 0 : 1);
  // The agent took the review back, or the person dismissed the card: nothing was answered.
  const closed = said.already_resolved && (said.status === "withdrawn" || said.status === "dismissed");
  // Another device's press won (already_resolved): its answer stands, and the notes it did not send are still this person's.
  if (said.refused || said.error) useInboxStore.getState().unpaintPlanAnswer(decisionId, landed);
  let back = 0;
  if (typeof key === "string") for (const n of notes ?? []) {
    if (said.sent?.includes(n.client_id) || (useInboxStore.getState().reviewComments[key] ?? []).some((c) => c.id === n.client_id)) continue;
    useInboxStore.getState().addReviewComment(key, noteOfWire(n, key));
    back++;
  }
  if (awaited.has(decisionId)) return;
  // The answer on record is the one that was pressed (its reply was lost): the press stands, and there is nothing to tell.
  if (same && !back) return;
  const why = said.error ?? (closed ? (said.status === "withdrawn" ? "the agent took this review back" : "this review was dismissed") : "it was answered on another device first");
  useInboxStore.setState({ lastDispatchFailure: { action: "answerPlanReview", args, message: back ? `${why}. Your notes are back on the plan` : why, at: Date.now() } });
}

/** Press a card. Null when it went (or waits in the outbox), else what to tell the person. */
export async function pressPlanCard(o: { decisionId: string; verdict: "approve" | "changes"; hash: string; key: string; round: number }): Promise<PlanPressNotice | null> {
  const store = useInboxStore.getState();
  const taken = planTextNotes(store.reviewComments[o.key]);
  if (o.verdict === "changes" && !taken.some(planNoteTaken)) return { kind: "none" };
  const notes = carriedNotes(taken, o.round);
  // Out of the rail in this paint (the server keeps its copies: sent = true drops no record), and back unless the press settles.
  for (const c of taken) store.removeReviewComment(o.key, c.id, true);
  awaited.add(o.decisionId);
  try {
    // By the time this answers, settlePlanPress has put back what a refused press took.
    const result = await store.answerPlanReview(o.decisionId, o.verdict, o.hash, notes, o.key);
    const refusal = planAnswerRefusal(result);
    if (refusal) return refusal.refused === "superseded" ? { kind: "superseded", round: refusal.round } : refusal.refused === "gone" ? { kind: "gone" } : refusal.refused === "no_notes" ? { kind: "none" } : refusal.refused === "too_many" ? { kind: "full", count: refusal.count ?? 1 } : refusal.refused === "not_taken" ? { kind: "not_taken", count: refusal.count ?? 1 } : { kind: "stale" };
    // The server turned it away with words and no refusal kind (not asked, not the session's, no such review): nothing was
    // answered, so the card is not the person's to call answered, and the notes are theirs still.
    return (result as { error?: string } | null)?.error ? { kind: "failed" } : null;
  } catch (error) {
    // A press that is still on its way (parked, queued for a retry) carries its notes in its own arguments, and the server
    // keeps its copies of them: nothing is lost, and what the server says later is settled then. Only a press that will
    // never land gives them back here.
    if (!isRefusedDispatchError(error)) return null;
    settlePlanPress([o.decisionId, o.verdict, o.hash, notes, o.key], { error: "refused" }, false);
    return { kind: "failed" };
  } finally {
    awaited.delete(o.decisionId);
  }
}
