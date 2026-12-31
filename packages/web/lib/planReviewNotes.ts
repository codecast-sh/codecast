// A plan's notes in the review rail, and their record on the server.
//
// The notes are written where every document's are: the rail's batch
// (`reviewComments["doc:<docId>"]`, lib/reviewActions). For a plan under review
// each batch write also hands its notes to the server (store savePlanNotes /
// removePlanNotes), so a note survives a reload and shows on the person's other
// devices, and the server sends them with Request changes. The server's notes
// come back into the batch here (hydratePlanBatch). Two homes, as the quote
// record has: the batch is what the rail draws, the server's rows are what is
// sent. Pure: no store import, so the store's own writers can use it.

import { PLAN_NOTES_PER_SAVE, PLAN_OVERVIEW_BLOCK, overviewNoteId } from "@codecast/shared/contracts/planReview";
import type { PendingComment } from "./quoteFormat";

/** The server's shape for one note (convex plan_notes through dispatch savePlanNotes). `writer` names this window and `rev`
 *  is the revision the words were built on: the server tells two windows of one person apart by these, never by their clocks. */
export type PlanNoteWire = { client_id: string; round: number; quote: string; body: string; block_index: number; created_at: number; updated_at: number; writer?: string; rev?: number };

/** One note as planReviewState sends it. */
export type PlanNoteRow = PlanNoteWire & { author_id: string; sent_at?: number };

/** This window's name as a writer of notes. */
const WINDOW_WRITER: string = (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).slice(0, 12);

/** Set on a plan's review card (convex lib/planReview): the plan, the round asked about, and the text's hash. */
export type PlanReviewMark = { plan_review?: { plan_id: string; round: number; hash: string } | null };

/** What the store holds for a plan under review: its notes kept the way the quote record is, and the answer to its card (convex answerPlanReview). */
export interface PlanReviewActions {
  savePlanNotes: (planId: string, drafts: PlanNoteWire[]) => void;
  removePlanNotes: (clientIds: string[]) => void;
  hydratePlanNotes: (key: string, notes: PlanNoteRow[], me: string) => void;
  /** `key` is the batch the notes came from: the server has no use for it, and a press refused after a reload finds its way back by it. */
  answerPlanReview: (decisionId: string, verdict: "approve" | "changes", hash: string, notes: PlanNoteWire[], key: string) => Promise<unknown>;
  /** `landed`: the server answered the call (with a refusal), so a row it has settled since keeps what it says. */
  unpaintPlanAnswer: (decisionId: string, landed?: boolean) => void;
  /** Re-file the comments of one message key under another, in one write: each keeps its id, so an editor open on one carries on. */
  moveReviewComments: (conversationId: string, from: string, to: string) => void;
}

type PlanState = {
  plans?: Record<string, unknown>;
  sessionDecisions: Record<string, { plan_review?: { plan_id: string; round: number } | null } | undefined>;
  reviewComments: Record<string, PendingComment[] | undefined>;
  savePlanNotes: (planId: string, drafts: PlanNoteWire[]) => void;
  removePlanNotes: (clientIds: string[]) => void;
};

/** The plan a batch key belongs to while that plan is under review, and the round now open. Null for every other batch. */
export function planBatchOf(state: Pick<PlanState, "plans" | "sessionDecisions">, key: string): { planId: string; round: number } | null {
  if (!key.startsWith("doc:")) return null;
  const docId = key.slice(4);
  let found: { planId: string; round: number } | null = null;
  for (const r of Object.values(state.sessionDecisions)) {
    const review = r?.plan_review;
    if (!review || (state.plans?.[String(review.plan_id)] as { doc_id?: string } | undefined)?.doc_id !== docId) continue;
    if (!found || review.round > found.round) found = { planId: String(review.plan_id), round: review.round };
  }
  return found;
}

/** Does a batch item of this key have a server twin? Text notes of a plan under review do. */
export function isPlanNoteOf(state: Pick<PlanState, "plans" | "sessionDecisions">, key: string, item: PendingComment): boolean {
  return !item.image && !item.page && !item.proposal && !!planBatchOf(state, key);
}

/** A note goes to the server with the round it was written on. `round` is the open one, for a note that was written before it knew its own. */
const toWire = (item: PendingComment, round: number): PlanNoteWire => ({ client_id: item.id, round: item.round ?? overviewRoundOf(item) ?? round, quote: item.quote, body: item.body, block_index: item.blockIndex, created_at: item.createdAt, updated_at: item.updatedAt ?? item.createdAt, writer: WINDOW_WRITER, rev: item.rev ?? 0 });

/** The batch item a wire note was made from: what a press carried, put back when the server refuses it. A note with a revision is one the server has held. */
export const noteOfWire = (n: PlanNoteWire, key: string): PendingComment => ({ id: n.client_id, messageId: key, blockIndex: n.block_index, quote: n.quote, body: n.body, createdAt: n.created_at, updatedAt: n.updated_at, round: n.round, ...(n.rev ? { rev: n.rev, serverNote: true } : {}) });

/** After a batch write on a plan's key: save the notes among `ids` still in the batch, drop the ones in `removed`.
 *  False when the key is no plan under review, so the caller goes on to the quote record. */
export function mirrorPlanBatch(state: PlanState, key: string, ids: string[], removed: string[] = []): boolean {
  const plan = planBatchOf(state, key);
  if (!plan) return false;
  const wanted = new Set(ids);
  const drafts = (state.reviewComments[key] ?? []).filter((c) => wanted.has(c.id) && isPlanNoteOf(state, key, c)).map((c) => toWire(c, plan.round));
  saveInChunks(state, plan.planId, drafts);
  for (let i = 0; i < removed.length; i += PLAN_NOTES_PER_SAVE) state.removePlanNotes(removed.slice(i, i + PLAN_NOTES_PER_SAVE));
  return true;
}

/** The server takes PLAN_NOTES_PER_SAVE notes a save: more are sent in several, so none is cut off. */
export function saveInChunks(state: Pick<PlanReviewActions, "savePlanNotes">, planId: string, drafts: PlanNoteWire[]): void {
  for (let i = 0; i < drafts.length; i += PLAN_NOTES_PER_SAVE) state.savePlanNotes(planId, drafts.slice(i, i + PLAN_NOTES_PER_SAVE));
}

/**
 * Bring the server's notes (the viewer's own) into the batch of `key`: one the batch lacks is added, one the server has
 * sent leaves the batch, one the server held and no longer does (removed on another device) leaves too. For a note both
 * hold the newer write wins, by the time its writer stamped (`updatedAt`, the server's `updated_at`): the server's text
 * lands in the batch when it is newer and the note is not the one being edited here. `draft.reviewComments` may be a
 * store draft.
 */
export function hydratePlanBatch(draft: { reviewComments: Record<string, PendingComment[] | undefined> }, key: string, notes: PlanNoteRow[], me: string, editing: string | null = null): void {
  const mine = notes.filter((n) => String(n.author_id) === me);
  const live = new Map(mine.filter((n) => n.sent_at === undefined).map((n) => [n.client_id, n]));
  const known = new Set(mine.map((n) => n.client_id));
  const list = draft.reviewComments[key] ?? [];
  // A note the server held (it carries `serverNote`) and no longer does was removed on another device. One it has
  // sent leaves too. One it never held stays, for the caller to upload.
  const kept = list.filter((c) => !(known.has(c.id) && !live.has(c.id)) && !(c.serverNote && !known.has(c.id)));
  const have = new Set(kept.map((c) => c.id));
  const added: PendingComment[] = [];
  for (const n of live.values()) if (!have.has(n.client_id)) added.push({ id: n.client_id, messageId: key, blockIndex: n.block_index, quote: n.quote, body: n.body, createdAt: n.created_at, updatedAt: n.updated_at, round: n.round, ...(n.rev !== undefined ? { rev: n.rev } : {}), serverNote: true });
  for (const c of kept) {
    const n = live.get(c.id);
    if (!n) continue;
    if (c.round === undefined) c.round = n.round;
    const same = n.body === c.body && n.quote === c.quote;
    const take = () => { c.body = n.body; c.updatedAt = n.updated_at; c.rev = n.rev; delete c.dirty; };
    if (n.rev === undefined) {
      // A server from before revisions: the writer's own clock, as before.
      if (c.id !== editing && n.updated_at > (c.updatedAt ?? c.createdAt)) take();
    } else if (same) {
      c.rev = n.rev;
      delete c.dirty;
    } else if (n.rev > (c.rev ?? 0)) {
      // Another window's text. Mine is on the way (dirty) or being typed: it stays, unless the server holds it as a note of its own beside this one.
      const kept = mine.some((f) => f.client_id.startsWith(`${c.id}~`) && f.body === c.body && f.quote === c.quote);
      if (c.id !== editing && (!c.dirty || kept)) take();
    } else if (n.writer === WINDOW_WRITER) c.rev = Math.max(c.rev ?? 0, n.rev);
  }
  const next = [...kept, ...added];
  for (const c of next) if (!c.serverNote && known.has(c.id)) c.serverNote = true;
  if (next.length) {
    if (next.length !== list.length || added.length) draft.reviewComments[key] = next;
  } else if (list.length) delete draft.reviewComments[key];
}

/** The batch's notes the server has never held: written before the review began or while offline, for the caller to upload. */
export function localOnlyNotes(list: PendingComment[] | undefined, notes: PlanNoteRow[]): PendingComment[] {
  const known = new Set(notes.map((n) => n.client_id));
  return (list ?? []).filter((c) => !known.has(c.id) && !c.serverNote && !c.image && !c.page && !c.proposal);
}

export { toWire as planNoteWire };

/**
 * The press on a plan's card, painted at once: the card answered with Approve or Request changes. The server's answer
 * (convex answerPlanReview) writes the session's message, so nothing is sent from here. `null` takes a refused press
 * back, and the server's row then says what the card is.
 */
export function paintPlanAnswer(draft: { sessionDecisions: Record<string, any> }, decisionId: string, verdict: "approve" | "changes" | null, agentTabUser?: string): void {
  const row = draft.sessionDecisions[decisionId];
  if (!row?.plan_review) return;
  if (verdict === null) {
    if (row.status === "answered") { row.status = "pending"; row.answer_index = undefined; row.resolved_at = undefined; row.answered_by = undefined; }
    return;
  }
  if (row.status !== "pending") return;
  row.status = "answered";
  row.answer_index = verdict === "approve" ? 0 : 1;
  row.resolved_at = Date.now();
  // The recorded route, painted as an ordinary card's is (inboxStore answerDecisionDraft): the person sees where it was answered at once.
  if (agentTabUser !== undefined) row.answered_by = { kind: "user", id: agentTabUser, agent_tab: true };
}

/** The id of the one overview comment ("Comment on the plan") of a round. */
export { overviewNoteId };

/** The round an overview comment was written on, from its id (`overview:<plan>:<round>`): for a note kept before notes carried their round. */
export const overviewRoundOf = (c: { id: string; blockIndex: number }): number | undefined => {
  const n = c.blockIndex === PLAN_OVERVIEW_BLOCK ? Number(c.id.split(":")[2]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/** The comments on the whole plan the batch holds from rounds before `round`: written there and never sent, they go with the next press, named with their round. */
export const earlierOverviews = (list: PendingComment[] | undefined, round: number): PendingComment[] =>
  (list ?? []).filter((c) => isOverviewNote(c) && (c.round ?? overviewRoundOf(c) ?? round) < round);

/** The batch's note that comments on the whole plan, not on a quote. */
export const isOverviewNote = (c: { blockIndex: number }): boolean => c.blockIndex === PLAN_OVERVIEW_BLOCK;

/** The overview comment as a batch item: no quote, and the id every device derives the same way. */
export const overviewItem = (planId: string, round: number, key: string, body: string, at: number): PendingComment => ({ id: overviewNoteId(planId, round), messageId: key, blockIndex: PLAN_OVERVIEW_BLOCK, quote: "", body, createdAt: at, updatedAt: at, round, dirty: true });

/** A new text of a comment, written here. On a document it is stamped with this window's time and marked as on its way to
 *  the server, where a plan's notes are; a quote for a message has no such twin and stays as it was. */
export function writeBody(key: string, c: PendingComment, body: string): void {
  c.body = body;
  if (!key.startsWith("doc:")) return;
  c.updatedAt = Date.now();
  c.dirty = true;
}

/** A note of a plan under review knows its round from the moment it is written, and keeps it: the round open then, never the one open when it is sent. */
export function withPlanRound(state: Pick<PlanState, "plans" | "sessionDecisions">, key: string, c: PendingComment): PendingComment {
  if (c.round !== undefined) return c;
  const plan = planBatchOf(state, key);
  return plan ? { ...c, round: plan.round } : c;
}

/** Every note the batch holds for the press to carry in its own message: the server saves them first, then sends. */
export function carriedNotes(list: PendingComment[] | undefined, round: number): PlanNoteWire[] {
  return (list ?? []).filter((c) => !c.image && !c.page && !c.proposal).map((c) => toWire(c, round));
}
