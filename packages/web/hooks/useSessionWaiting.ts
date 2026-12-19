import { useMemo } from "react";
import { filterInboxScope, pendingSendIdsOf, useTrackedStore } from "../store/inboxStore";
import { askedOfViewer, decisionQueueItems, queuesDecision, type QueueItem } from "../lib/decisionQueue";
import { waitingOnYou } from "../lib/recapWaiting";
import { ownAskItem, sessionAsk } from "./useDecisionQueue";

/** What is waiting on the viewer in one session, built the way the Decisions
 *  queue builds it (buildDecisionQueue) for this session alone: its open
 *  `cast decide` rows asked of the viewer, blocking ones first, and its own
 *  question or permission prompt (an AskUserQuestion, a tool permission) when no
 *  queued authored row covers it. Pure, so the same state gives the queue's answer. */
export function sessionWaitingItems(
  state: { sessionDecisions: Record<string, any>; sessions: Record<string, any>; questionResolutions?: any; currentUser?: { _id?: unknown } | null; pendingMessages?: Record<string, any[]>; sessionsWithQueuedMessages?: ReadonlySet<string> },
  conversationId: string,
): QueueItem[] {
  const meId = state.currentUser?._id?.toString?.();
  const mine: Record<string, any> = {};
  for (const d of Object.values(state.sessionDecisions) as any[]) if (sessionAsk(d, conversationId)) mine[d._id] = d;
  const row = state.sessions[conversationId];
  const sessions = row ? { [conversationId]: row } : {};
  const items = decisionQueueItems(mine, sessions, (d) => d.status === "pending" && askedOfViewer(d, meId)).sort(
    (a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt,
  );
  const queued = Object.values(mine).some((d) => queuesDecision(d, meId));
  const ownRow = row && !queued ? filterInboxScope(sessions, "mine", meId)[conversationId] : undefined;
  const ask = ownRow ? ownAskItem(ownRow, state.questionResolutions, pendingSendIdsOf(state, Date.now())) : null;
  return waitingOnYou(ask ? [...items, ask] : items);
}

const itemSig = (items: readonly QueueItem[]) => items.map((i) => `${i.key}:${i.source}:${i.createdAt}:${i.question}`).join("|");

/** What is waiting on the person in one session, from the store. Signature-gated: a liveness heartbeat on the session row wakes nothing. */
export function useSessionWaiting(conversationId: string | null | undefined): QueueItem[] {
  const s = useTrackedStore([
    (st: any) => (conversationId ? itemSig(sessionWaitingItems(st, conversationId)) : ""),
    (st: any) => st.currentUser?._id,
  ]);
  const items = conversationId ? sessionWaitingItems(s as any, conversationId) : [];
  const sig = itemSig(items);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature stands in for the churny rows
  return useMemo(() => items, [sig]);
}
