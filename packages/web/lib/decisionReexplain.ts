// Re-explain on a decision card, for web and phone alike (both import this
// file, so it imports by relative path). The card reads as rewriting the
// moment the reader taps; the server writes the reader's own rewrite (convex
// decisionReexplain.ts) and the row's echo carries it. The card's words for
// everyone else never change.

import { freshestReexplain, reexplainFailure, reexplainOverdue, reexplainPending, reexplainText, type ReexplainState, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
import type { ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { settleEchoedSend } from "./decisionDiscussion";
import { useNowWhen } from "../hooks/useCoarseNow";

function newReexplainId(): string {
  const id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `reexplain:${id}`;
}

// A card the store does not hold (a fixture, as the marketing hero draws) sends nothing.
const held = (decisionId: string) => {
  const s = useInboxStore.getState();
  return !!(s.sessionDecisions[decisionId] ?? s.decisionDetails[decisionId]);
};

/**
 * Ask for the card in other words. Resolves with the refusal, if the server refused.
 * The outbox carries the request; `client` also runs it at once (convex
 * decisionReexplain.run), so the rewrite never waits on the server's scheduler
 * queue. Without a client, or if that call fails, the scheduled fallback writes it.
 */
export function reexplainDecision(decisionId: string, style: ReexplainStyle, client?: Pick<ConvexReactClient, "action"> | null): Promise<string | null> {
  if (!held(decisionId)) return Promise.resolve(null);
  const store = useInboxStore.getState();
  const clientId = newReexplainId();
  const sent = store.reexplainDecision(decisionId, style, clientId);
  client?.action(api.decisionReexplain.run, { decision: decisionId, style, client_id: clientId }).catch(() => {});
  return settleEchoedSend(sent, () => useInboxStore.getState().reexplainRefused(decisionId));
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
 * queue row, else the opened detail: store decisionReexplainSlice), and the
 * request from whichever copy of the card is newest (freshestReexplain).
 */
export function useViewerReexplain(row: { _id?: string; reexplain?: ReexplainState | null } | null | undefined) {
  const marks = useInboxStore((s) => {
    const m = row?._id ? (s.sessionDecisions[row._id] ?? s.decisionDetails[row._id]) : null;
    return m ? `${m.reexplain_req ?? ""}|${m.reexplain_off ?? ""}` : null;
  });
  // Each copy the store holds of the card (queue or team row, opened detail): whichever was fed last carries the answer.
  const listed = useInboxStore((s) => (row?._id ? s.sessionDecisions[row._id]?.reexplain ?? null : null));
  const opened = useInboxStore((s) => (row?._id ? s.decisionDetails[row._id]?.decision?.reexplain ?? null : null));
  const [req, off] = (marks ?? "|").split("|");
  const view = { reexplain: freshestReexplain(freshestReexplain(row?.reexplain, listed), opened), reexplain_req: req || null, reexplain_off: off || null };
  const now = useNowWhen((t) => (reexplainOverdue(view, t) ? "overdue" : ""), 5_000);
  if (reexplainOverdue(view, now)) return { text: null, pending: false, failure: "Took too long", live: marks !== null };
  return { text: reexplainText(view), pending: reexplainPending(view), failure: reexplainFailure(view), live: marks !== null };
}
