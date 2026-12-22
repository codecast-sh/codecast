export class PendingDeliveryHeldError extends Error {
  constructor() {
    super("Pending message is no longer admitted for delivery");
  }
}

// The target conversation is retired (killed, closed, completed): nothing may
// bring its session back on its own, so no automatic attempt can deliver. The
// row stays "pending" with nothing written, and goes out when a person revives
// the session (a resume or a send clears the retirement, which re-fires the
// pending scan). Marking it "injected" first and re-pending it after the
// resume gate refused cost two row writes per attempt, forever (ct-101300).
export class RetiredConversationHoldError extends PendingDeliveryHeldError {
  constructor() {
    super();
    this.message = "its conversation is retired and nothing may resume it on its own";
  }
}

// Its session's saved start is running again (accountStartHold.ts) and takes the message once it is up.
export class StartUnderWayHoldError extends PendingDeliveryHeldError {
  constructor() {
    super();
    this.message = "the session is already starting";
  }
}

type ClaimService = { claimPendingMessageForDelivery(messageId: string, conversationId?: string, use?: "scan" | "paste"): Promise<unknown> };

export async function requirePendingDeliveryAdmission(
  syncService: ClaimService,
  messageId: string,
  conversationId: string,
  use?: "paste",
): Promise<void> {
  if (!await syncService.claimPendingMessageForDelivery(messageId, conversationId, use)) throw new PendingDeliveryHeldError();
}

/**
 * One admission per delivery attempt, then a re-check before each paste. The
 * claim admits only a row still "pending", and every injection path marks the
 * row "injected" before it pastes; so a path that fails after its own mark (a
 * terminal with no reachable tty, then the auto-resume fallback) was refused
 * by its own fallback and the message sat until the stale-injected healer
 * re-pended it — the human's decision reply to a session looped that way for
 * hours on 2026-09-07. The re-check ("paste") passes a row this device already
 * marked injected, and refuses one `cast send --cancel` took while the attempt
 * ran: the claim holds a cancel off for minutes, not for an attempt that
 * outlasts it (a laptop asleep mid-attempt, a long chunked paste). A refused
 * admission is asked again, so a genuine cancellation is still honored.
 */
export function createDeliveryAdmission(
  syncService: ClaimService,
  messageId: string,
  conversationId: string,
): () => Promise<void> {
  let admitted = false;
  return async () => {
    await requirePendingDeliveryAdmission(syncService, messageId, conversationId, admitted ? "paste" : undefined);
    admitted = true;
  };
}
