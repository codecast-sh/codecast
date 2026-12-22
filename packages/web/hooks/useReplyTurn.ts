import { useInboxStore } from "../store/inboxStore";
import { replyTurn, type ReplyTurn } from "../lib/readAloud/turn";
import { useConversationApprovals } from "../components/simple/useLane";
import { useNowWhen } from "./useCoarseNow";

/** Where this conversation's turn stands, for reading a reply aloud (lib/readAloud/turn). Re-asked on a clock, since a stalled turn settles with time alone. */
export function useReplyTurn(conversationId: string): ReplyTurn {
  const approvals = useConversationApprovals(conversationId).length;
  const now = useNowWhen((t) => replyTurn(useInboxStore.getState().sessions[conversationId] as any, approvals, t), 5_000);
  return useInboxStore((s) => replyTurn(s.sessions[conversationId] as any, approvals, now));
}
