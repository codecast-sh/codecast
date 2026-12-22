// Whether the agent's turn is still open, as read aloud asks it. A reply is
// read only once its turn is over, and the lane's own rule (conversationState)
// is not that question for a daemon's session: it calls the turn done the
// moment its status says idle, a second or two before the final answer syncs,
// and it calls a turn that waits on the person done too. So:
//
//   open  the person is wanted (a question, a permission, an open approval) or
//         a message waits for the agent: nothing is read
//   live  the app's one liveness rule (sessionLiveAt) still holds the session,
//         the idle grace the inbox itself keeps: the last reply is read after
//         it has held still for a few seconds (REPLY_QUIET_MS), not before
//   over  the rest: the last reply is read once it has settled
import { agentStatusAt, sessionLiveAt } from "../liveness";

type TurnRow = Parameters<typeof sessionLiveAt>[0] & { has_pending?: boolean | null; awaiting_input?: boolean | null; auq_open?: boolean | null };

export type ReplyTurn = "open" | "live" | "over";

export function replyTurn(row: TurnRow | undefined, openApprovals: number, now: number): ReplyTurn {
  if (!row) return "over";
  if (openApprovals > 0 || row.awaiting_input || row.auq_open || agentStatusAt(row, now) === "permission_blocked" || row.has_pending) return "open";
  return sessionLiveAt(row, now) ? "live" : "over";
}
