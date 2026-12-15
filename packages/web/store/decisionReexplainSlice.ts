// Re-explain on a decision card (convex decisionReexplain.ts): a reader's own
// rewrite of the card's explanation. The card reads as rewriting the moment
// the reader taps (`reexplain_req`), the side effect of the same name asks for
// the rewrite, and Original puts it away at once (`reexplain_off`) while its
// side effect drops the reader's entry. Both marks are this window's alone,
// never sent. Spread into the store (inboxStore).
import { asyncAction, sync } from "./mutativeMiddleware";
import { viewerReexplain, type ReexplainEntry } from "@codecast/shared/contracts/decisionReexplain";

/** The Re-explain fields on a decision row (SessionDecisionItem). */
export type ReexplainRowFields = {
  /** Each reader's own rewrite of context_md, which never changes. */
  reexplains?: ReexplainEntry[] | null;
  /** How many times readers asked for this card in other words. */
  reexplain_count?: number;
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

export function createDecisionReexplainSlice(): DecisionReexplainSliceActions {
  return {
    reexplainDecision: asyncAction(function (this: any, decisionId: string, _style: string, clientId: string) {
      const row = this.sessionDecisions[decisionId];
      if (row) row.reexplain_req = clientId;
    }) as DecisionReexplainSliceActions["reexplainDecision"],
    // A refused request takes its mark back, so the card stops reading as rewriting.
    reexplainRefused: sync(function (this: any, decisionId: string) {
      const row = this.sessionDecisions[decisionId];
      if (row) row.reexplain_req = undefined;
    }) as DecisionReexplainSliceActions["reexplainRefused"],
    restoreDecisionContext: asyncAction(function (this: any, decisionId: string) {
      const row = this.sessionDecisions[decisionId];
      if (!row) return;
      const mine = viewerReexplain(row, String(this.currentUser?._id ?? ""));
      if (mine) row.reexplain_off = mine.client_id;
      row.reexplain_req = undefined;
    }) as DecisionReexplainSliceActions["restoreDecisionContext"],
  };
}
