import { isConvexId } from "../lib/entityLinks";
import { clearDocSyncCache } from "../lib/docSyncCache";
import { CLOSED_DECISION_DOC } from "@codecast/shared/contracts/changeCard";
import type { useInboxStore } from "./inboxStore";
import { sync } from "./mutativeMiddleware";

type Draft = ReturnType<typeof useInboxStore.getState>;

// A doc the server no longer shows this person leaves every copy, not only the
// list: its body (memory and disk, which the exclude authorizes), its row in the
// mention list, and the editor's own copy.
export function forgetDocBodyInDraft(draft: Draft, id: string, now: number): void {
  if (draft.docDetails[id]) delete draft.docDetails[id];
  if (draft.mentionIndex?.docs?.[id]) delete draft.mentionIndex.docs[id];
  if (isConvexId(id)) (draft.pending as any)[`docDetails:${id}`] = { type: "exclude", ts: now };
  clearDocSyncCache(id);
  closeDecisionDocInDraft(draft, id);
}

// A decision it is attached to stays, with the server's fixed words where the
// document stood (convex lib/limitedDoc), until the server has answered for it
// again, which the caller asks at once (refetchDecisionsOfDocs).
// The reader's own rewrite of the card was made from the text, so it goes too.
function closeDecisionDocInDraft(draft: Draft, docId: string): void {
  for (const detail of Object.values(draft.decisionDetails)) {
    if (detail.doc?._id !== docId) continue;
    detail.doc = { ...detail.doc, title: CLOSED_DECISION_DOC, content: CLOSED_DECISION_DOC };
    for (const row of [detail.decision, draft.sessionDecisions[detail._id]] as Array<{ reexplain?: unknown } | undefined>) if (row?.reexplain) row.reexplain = null;
    for (const card of Object.values(draft.trialCards)) if (card.decision?._id === detail._id && card.doc_md) card.doc_md = CLOSED_DECISION_DOC;
  }
}

export type ClosedDocsSliceActions = {
  // The detail query answered null for a doc we have cached: it was deleted or
  // access was revoked — drop the cached body so the page shows "not found"
  // instead of stale content forever.
  dropDocDetail: (id: string) => void;
  /** The server has answered for these decisions again: their cards take the document's words from it. */
  reopenDecisionDocs: (decisionIds: string[]) => void;
};

export function createClosedDocsSlice(): ClosedDocsSliceActions {
  return {
    dropDocDetail: sync(function (this: Draft, id: string) {
      forgetDocBodyInDraft(this, id, Date.now());
    }),

    reopenDecisionDocs: sync(function (this: Draft, decisionIds: string[]) {
      for (const card of Object.values(this.trialCards)) {
        const text = card.decision && decisionIds.includes(card.decision._id) ? this.decisionDetails[card.decision._id]?.doc?.content : undefined;
        if (text && card.doc_md === CLOSED_DECISION_DOC) card.doc_md = text;
      }
    }),
  };
}
