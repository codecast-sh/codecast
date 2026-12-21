/**
 * The transcript's turn state and the status corrections it licenses: pure
 * functions of their arguments, read by the daemon's status reconcile
 * (daemon.ts re-exports them for its tests).
 */
import type { AgentStatus } from "@codecast/shared/contracts";

// Turn-completion state derived from a Claude JSONL transcript tail. This is the
// universal ground truth for "is the agent mid-turn or done" -- every session
// writes a transcript, unlike a tmux pane (a bare-terminal session has none).
export type TranscriptTurnState =
  | "idle"     // last real message is an assistant turn that ended (end_turn etc.)
  | "active"   // mid-turn: a pending tool_use, or a user/tool_result awaiting reply
  | "unknown"; // streaming/partial/no parseable real message -> defer, never guess

// Decides whether the hook-driven status (lastSentAgentStatus) should be corrected
// against the transcript turn-state. The status hook is a last-write-wins latch: if
// a lifecycle transition is lost end-to-end (e.g. the Stop hook never reaches the
// daemon), the latch freezes at the wrong value and the heartbeat re-broadcasts it
// forever. The 2026-04-14 heartbeat-carries-status fix only repairs server<-daemon
// drift; it cannot repair a wrong *local* value -- this does.
//
// Corrects only on a positive structural signal in either direction, deferring on
// anything ambiguous, so it can never be wrong:
//   - active (working/thinking) but transcript ended its turn  -> idle (lost Stop)
//   - quiet (idle/connected) but transcript is mid-turn         -> working (lost activity hook)
// Everything else is untouched: a genuine long tool run is `active` (never flipped to
// idle), `unknown` defers, and permission_blocked/resuming/stopped/compacting are
// owned by other code paths.
export function reconciledStatus(
  stored: AgentStatus | undefined,
  turn: TranscriptTurnState,
): AgentStatus | null {
  const isActive = stored === "working" || stored === "thinking";
  const isQuiet = stored === "idle" || stored === "connected";
  if (isActive && turn === "idle") return "idle";
  if (isQuiet && turn === "active") return "working";
  return null;
}

// reconciledStatus with background-task awareness layered on:
//   - a turn-ended correction lands on "waiting" instead of "idle" while the
//     transcript still holds open background work (the harness will re-invoke);
//   - a stored "waiting" self-heals in both directions: forward to "working"
//     when the transcript went active (task notification arrived but the
//     activity hook was lost), and down to "idle" once the turn is ended with
//     no open work left (lost final Stop hook). Ambiguity defers, as ever.
//   - a stored DECLARED verdict ("dormant" / "done") wakes forward to "working"
//     when the transcript went active and otherwise holds: the agent said so,
//     and the declaration is spent only by the next turn start (which is that
//     very wake). A declaration made this turn also outranks the open-task
//     "waiting" on any correction that would otherwise land on idle.
export function reconciledStatusWithTasks(
  stored: AgentStatus | undefined,
  turn: TranscriptTurnState,
  hasOpenTasks: boolean,
  declared: "dormant" | "done" | null = null,
): AgentStatus | null {
  if (stored === "dormant" || stored === "done") {
    return turn === "active" ? "working" : null;
  }
  if (stored === "waiting") {
    if (turn === "active") return "working";
    if (turn === "idle" && !hasOpenTasks) return declared ?? "idle";
    return null;
  }
  const base = reconciledStatus(stored, turn);
  if (base !== "idle") return base;
  return declared ?? (hasOpenTasks ? "waiting" : "idle");
}
