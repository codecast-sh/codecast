// Which single status row renders under an outgoing phone bubble.
// Unconfirmed always takes precedence over _isFailed: the coverage poll
// (StoreSyncBridge -> getMessageCoverageV2 -> markOptimisticAsFailed) sets
// _isFailed on every server-failed row while leaving _isOptimistic true,
// including rows failed as unconfirmed after already being typed into the
// agent. Showing both "No confirmation from the agent yet" and "Failed to
// send" contradicts itself and misstates what happened.
export type MobilePendingStatusKind = "unconfirmed" | "failed" | "held" | "mid_turn" | "queued" | null;

export function mobilePendingStatusKind(opts: {
  isUnconfirmed: boolean;
  isFailed?: boolean;
  isPending: boolean;
  isQueued: boolean;
  holdReason?: string;
  hosted: boolean;
  agentMidTurn: boolean;
}): MobilePendingStatusKind {
  if (opts.isUnconfirmed) return "unconfirmed";
  if (opts.isFailed) return "failed";
  if (opts.holdReason) return "held";
  if (opts.isPending && !opts.hosted && opts.agentMidTurn) return "mid_turn";
  if (opts.isQueued) return "queued";
  return null;
}
