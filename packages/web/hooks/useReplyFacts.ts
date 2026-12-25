import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import type { ReplyFacts } from "@codecast/shared/contracts/readAloudReply";
import { useConversationApprovals } from "../components/simple/useLane";
import { agentStatusAt, sessionLiveAt } from "../lib/liveness";
import { useNowWhen } from "./useCoarseNow";

/** What a conversation's row and decisions say about its turn, for reading a reply aloud (the rest of the facts are this window's). */
export type ReplyTurnFacts = Pick<ReplyFacts, "status" | "live" | "hasPending" | "awaitingInput" | "blockingDecisions">;

type Row = Parameters<typeof sessionLiveAt>[0] & { has_pending?: boolean | null; awaiting_input?: boolean | null; auq_open?: boolean | null };
const rowOf = (id: string) => useInboxStore.getState().sessions[id] as Row | undefined;
const statusOf = (row: Row | undefined, now: number) => (row ? agentStatusAt(row, now) : undefined);

/** The turn's facts, re-asked on a clock (a stalled turn settles with time alone) and woken by nothing else. */
export function useReplyFacts(conversationId: string): ReplyTurnFacts {
  const blockingDecisions = useConversationApprovals(conversationId).filter((d) => d.blocking).length;
  const now = useNowWhen((t) => {
    const row = rowOf(conversationId);
    return `${statusOf(row, t) ?? ""}|${row ? sessionLiveAt(row, t) : ""}`;
  }, 5_000);
  const status = useInboxStore((s) => statusOf(s.sessions[conversationId] as Row | undefined, now));
  const live = useInboxStore((s) => {
    const row = s.sessions[conversationId] as Row | undefined;
    return !!row && sessionLiveAt(row, now);
  });
  const hasPending = useInboxStore((s) => !!(s.sessions[conversationId] as Row | undefined)?.has_pending);
  const awaitingInput = useInboxStore((s) => {
    const row = s.sessions[conversationId] as Row | undefined;
    return !!(row?.awaiting_input || row?.auq_open);
  });
  return useMemo(() => ({ status, live, hasPending, awaitingInput, blockingDecisions }), [status, live, hasPending, awaitingInput, blockingDecisions]);
}
