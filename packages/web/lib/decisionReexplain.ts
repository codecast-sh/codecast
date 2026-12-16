// Re-explain on a decision card, for web and phone alike (both import this
// file, so it imports by relative path). The card reads as rewriting the
// moment the reader taps; the server writes the reader's own rewrite (convex
// decisionReexplain.ts) and the row's echo carries it. The card's words for
// everyone else never change.

import { reexplainFailure, reexplainPending, reexplainText, type ReexplainState, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
import { useInboxStore } from "../store/inboxStore";
import { settleEchoedSend } from "./decisionDiscussion";

function newReexplainId(): string {
  const id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `reexplain:${id}`;
}

// A card the store does not hold (a fixture, as the marketing hero draws) sends nothing.
const held = (decisionId: string) => {
  const s = useInboxStore.getState();
  return !!(s.sessionDecisions[decisionId] ?? s.decisionDetails[decisionId]);
};

/** Ask for the card in other words. Resolves with the refusal, if the server refused. */
export function reexplainDecision(decisionId: string, style: ReexplainStyle): Promise<string | null> {
  if (!held(decisionId)) return Promise.resolve(null);
  const store = useInboxStore.getState();
  return settleEchoedSend(store.reexplainDecision(decisionId, style, newReexplainId()), () => useInboxStore.getState().reexplainRefused(decisionId));
}

/** Put the asker's own words back on the card. */
export function restoreDecisionContext(decisionId: string): Promise<string | null> {
  if (!held(decisionId)) return Promise.resolve(null);
  return settleEchoedSend(useInboxStore.getState().restoreDecisionContext(decisionId), () => {});
}

/**
 * The viewer's Re-explain state on a card: their rewrite (null for the asker's
 * words), whether one is coming or failed, and whether the card is one the
 * store holds (a fixture, as the marketing hero draws, is not, and gets no
 * buttons). This window's marks are read from the record that holds them (the
 * queue row, else the opened detail: store decisionReexplainSlice).
 */
export function useViewerReexplain(row: { _id?: string; reexplain?: ReexplainState | null } | null | undefined) {
  const marks = useInboxStore((s) => {
    const m = row?._id ? (s.sessionDecisions[row._id] ?? s.decisionDetails[row._id]) : null;
    return m ? `${m.reexplain_req ?? ""}|${m.reexplain_off ?? ""}` : null;
  });
  const [req, off] = (marks ?? "|").split("|");
  const view = { reexplain: row?.reexplain ?? null, reexplain_req: req || null, reexplain_off: off || null };
  return { text: reexplainText(view), pending: reexplainPending(view), failure: reexplainFailure(view), live: marks !== null };
}
