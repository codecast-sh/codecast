// Re-explain on a decision card, for web and phone alike (both import this
// file, so it imports by relative path). The card reads as rewriting the
// moment the reader taps; the server writes the reader's own rewrite (convex
// decisionReexplain.ts) and the row's echo carries it. The card's words for
// everyone else never change.

import { reexplainFailure, reexplainPending, reexplainText, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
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

/** The viewer's Re-explain state on a card: their rewrite (null for the asker's words), whether one is coming or failed, and whether the card is one the store holds (a fixture, as the marketing hero draws, is not, and gets no buttons). */
export function useViewerReexplain(row: (Parameters<typeof reexplainText>[0] & { _id?: string }) | null | undefined) {
  const live = useInboxStore((s) => !!row?._id && !!(s.sessionDecisions[row._id] ?? s.decisionDetails[row._id]));
  return { text: reexplainText(row), pending: reexplainPending(row), failure: reexplainFailure(row), live };
}
