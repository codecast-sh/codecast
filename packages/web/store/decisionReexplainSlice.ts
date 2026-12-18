// Re-explain on a decision card (convex decisionReexplain.ts): a reader's own
// rewrite of the card's explanation. The card reads as rewriting the moment
// the reader taps (`reexplain_req`), the side effect of the same name asks for
// the rewrite, and Original puts it away at once (`reexplain_off`) while its
// side effect clears the reader's rewrite. Both marks are this window's alone,
// never sent. Spread into the store (inboxStore).
import { asyncAction, sync } from "./mutativeMiddleware";
import { freshestReexplain, type ReexplainState } from "@codecast/shared/contracts/decisionReexplain";

/** The Re-explain fields on a decision row (SessionDecisionItem). */
export type ReexplainRowFields = {
  /** The viewer's own rewrite of context_md (which never changes), as their feed carries it. */
  reexplain?: ReexplainState | null;
  /** The client id of this window's last request: the card reads as rewriting until the server settles it. */
  reexplain_req?: string;
  /** The client id of the rewrite this window put away with Original. */
  reexplain_off?: string;
};

export type DecisionReexplainSliceActions = {
  reexplainDecision: (decisionId: string, style: string, clientId: string) => Promise<unknown>;
  reexplainRefused: (decisionId: string) => void;
  restoreDecisionContext: (decisionId: string) => Promise<unknown>;
};

// The record that holds this window's marks: the queue row, else the opened
// detail (a card held only as a detail, as the phone's screen can be). A detail
// keeps them at its top level, which a push of its `decision` never replaces.
const marksOf = (draft: any, id: string) => draft.sessionDecisions[id] ?? draft.decisionDetails[id];

export function createDecisionReexplainSlice(): DecisionReexplainSliceActions {
  return {
    reexplainDecision: asyncAction(function (this: any, decisionId: string, _style: string, clientId: string) {
      const marks = marksOf(this, decisionId);
      if (marks) marks.reexplain_req = clientId;
    }) as DecisionReexplainSliceActions["reexplainDecision"],
    // A refused request takes its mark back, so the card stops reading as rewriting.
    reexplainRefused: sync(function (this: any, decisionId: string) {
      const marks = marksOf(this, decisionId);
      if (marks) marks.reexplain_req = undefined;
    }) as DecisionReexplainSliceActions["reexplainRefused"],
    restoreDecisionContext: asyncAction(function (this: any, decisionId: string) {
      const marks = marksOf(this, decisionId);
      if (!marks) return;
      const mine = freshestReexplain(this.sessionDecisions[decisionId]?.reexplain, this.decisionDetails[decisionId]?.decision?.reexplain);
      if (mine) marks.reexplain_off = mine.client_id;
      marks.reexplain_req = undefined;
    }) as DecisionReexplainSliceActions["restoreDecisionContext"],
  };
}
