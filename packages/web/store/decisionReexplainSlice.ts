// Re-explain on a decision card (convex decisionReexplain.ts): the card reads
// as rewriting the moment the reader taps (`reexplain_req`, this window's
// mark, never sent), the side effect of the same name rewrites its
// explanation, and restoreDecisionContext puts the asker's own words back in
// place. Spread into the store (inboxStore).
import { asyncAction, sync } from "./mutativeMiddleware";
import type { ReexplainState } from "@codecast/shared/contracts/decisionReexplain";

/** The Re-explain fields on a decision row (SessionDecisionItem). */
export type ReexplainRowFields = {
  /** While context_md holds a reader's rewrite, the asker's own words. */
  context_original_md?: string;
  /** The card's last Re-explain request, as the server keeps it. */
  reexplain?: ReexplainState | null;
  /** How many times readers asked for this card in other words. */
  reexplain_count?: number;
  /** The client id of this window's last request, never sent to the server: the card reads as rewriting until the server settles it. */
  reexplain_req?: string;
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
      if (!row || row.context_original_md === undefined) return;
      row.context_md = row.context_original_md || undefined;
      row.context_original_md = undefined;
    }) as DecisionReexplainSliceActions["restoreDecisionContext"],
  };
}
