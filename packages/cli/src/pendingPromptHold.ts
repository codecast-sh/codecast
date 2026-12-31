import { isLateAnswerResend } from "@codecast/shared/contracts/lateAnswer";

// A message the daemon refused to paste because the terminal was waiting for
// a human (a menu, a confirmation) is HELD, not failed. It keeps its retry
// budget, the conversation is skipped by the delivery scans for a short while
// (a re-pended row re-fires the subscription at once, and every attempt costs
// a claim and a pane capture), and the moment the prompt closes the hold is
// released and the pending scan runs again. Before this, each refusal counted
// as a failed attempt: ten of them in seven minutes marked a cast send
// undeliverable, and it sat for 49 minutes (2026-09-08).
// Wide enough that a dialog left open costs one refused attempt (a claim, a
// capture and a pre-paste mark) per window; a closed prompt releases at once.
//
// One hold for every author. A person's typed message and a session's cast
// send take the same path to the pane, so a dialog that refuses one refuses
// the other; only a card answer (a poll) goes through, because it is what
// closes the prompt. Keying the hold on the author let a typed message paste
// into a dialog a session message had just been refused (2026-09-15).
//
// A slash command that reaches a Claude pane mid-turn is held the same way:
// typed into the turn it would be queued and dropped, never run. Its hold is
// released when the turn settles (sendAgentStatus), and the window is the
// fallback when no settle is seen.
export const PROMPT_HOLD_MS = 45_000;

const holds = new Map<string, number>();
const expiries = new Map<string, ReturnType<typeof setTimeout>>();
let redrive: (() => void) | null = null;

// The delivery scan to run when a hold is released; the daemon installs its
// pending poll here.
export function setPendingRedrive(fn: (() => void) | null): void {
  redrive = fn;
}

// The hold re-drives delivery when it lapses. Nothing else marks that moment:
// a prompt dismissed in the terminal never reports itself closed, so the
// message waited for the next unrelated scan, up to a minute past the window
// (2026-09-24).
export function holdConversationForPrompt(conversationId: string, now: number = Date.now()): void {
  holds.set(conversationId, now);
  clearTimeout(expiries.get(conversationId));
  const expiry = setTimeout(() => {
    expiries.delete(conversationId);
    if (holds.get(conversationId) !== now) return;
    holds.delete(conversationId);
    redrive?.();
  }, PROMPT_HOLD_MS);
  expiry.unref?.();
  expiries.set(conversationId, expiry);
}

// Milliseconds a scan should still skip this conversation; 0 when it may try
// again (an expired hold is forgotten here, so a real prompt that stays open
// costs one refused attempt per hold window, never a spent budget).
export function promptHoldRemainingMs(conversationId: string, now: number = Date.now()): number {
  const at = holds.get(conversationId);
  if (at === undefined) return 0;
  const remaining = PROMPT_HOLD_MS - (now - at);
  if (remaining <= 0) {
    holds.delete(conversationId);
    return 0;
  }
  return remaining;
}

// The prompt closed (answered from the app, dismissed in the terminal): drop
// the hold and re-drive delivery now instead of waiting for the next poll.
export function releasePromptHold(conversationId: string): boolean {
  clearTimeout(expiries.get(conversationId));
  expiries.delete(conversationId);
  if (!holds.delete(conversationId)) return false;
  redrive?.();
  return true;
}

export function clearPromptHolds(): void {
  for (const expiry of expiries.values()) clearTimeout(expiry);
  expiries.clear();
  holds.clear();
  for (const failed of resumeFailures.values()) clearTimeout(failed.wake);
  resumeFailures.clear();
  honoredDedupRetries.clear();
}

// A conversation whose resume keeps failing (another process runs the session,
// the resume dies every time) is PARKED: a hold delays one message, so each
// queued one resumed on its own clock, forever. Attempts are counted per
// conversation; past the threshold the scan skips it for a doubling wait.
export const RESUME_PARK_AFTER = 5;
export const RESUME_PARK_MAX_MS = 30 * 60_000;
const RESUME_PARK_STEP_MS = 60_000;

const resumeFailures = new Map<string, { count: number; cause: string; until: number; fixed?: () => boolean; wake?: ReturnType<typeof setTimeout> }>();

// Count one failed resume. Returns how long the conversation is now parked, 0
// while it is below the threshold. Logs only when the park starts or its cause
// changes. `fixed` says the cause is gone: the wait ends at the next scan that finds it so.
export function noteResumeFailure(conversationId: string, cause: string, log: (line: string) => void, now: number = Date.now(), o: { maxMs?: number; fixed?: () => boolean } = {}): number {
  const maxMs = o.maxMs ?? RESUME_PARK_MAX_MS;
  const prev = resumeFailures.get(conversationId);
  const count = (prev?.count ?? 0) + 1;
  const waitMs = count < RESUME_PARK_AFTER ? 0 : Math.min(RESUME_PARK_STEP_MS * 2 ** (count - RESUME_PARK_AFTER + 1), maxMs);
  clearTimeout(prev?.wake);
  const wake = waitMs ? setTimeout(() => redrive?.(), waitMs) : undefined;
  wake?.unref?.();
  resumeFailures.set(conversationId, { count, cause, until: now + waitMs, fixed: o.fixed, wake });
  if (waitMs && (count === RESUME_PARK_AFTER || cause !== prev?.cause)) {
    log(`PARKED: conv=${conversationId.slice(0, 12)} after ${count} failed resumes: ${cause}; retrying less often, at most every ${maxMs / 60_000} min`);
  }
  return waitMs;
}

/** Why a conversation's last resume failed; undefined once one worked. */
export const resumeFailureCause = (conversationId: string): string | undefined => resumeFailures.get(conversationId)?.cause;

/** The failed resume just counted has a plainer cause (the agent is not installed here): messages queued behind the park say that one. */
export function knownResumeFailure(conversationId: string, cause: string): void {
  const failed = resumeFailures.get(conversationId);
  if (failed) failed.cause = cause;
}

export function resumeParkRemainingMs(conversationId: string, now: number = Date.now()): number {
  const failed = resumeFailures.get(conversationId);
  return !failed || failed.until <= now || failed.fixed?.() ? 0 : failed.until - now;
}

/** Something every waiting session may have waited for came back (a sign-in): each is tried now. */
export function endResumeParks(): void {
  for (const failed of resumeFailures.values()) failed.until = 0;
  if (resumeFailures.size) redrive?.();
}

// A row queued during a park was never attempted, so it has no reason to show
// its sender: repend it with the park's cause. A row that has a reason is not
// written again, and one still being delivered is its own attempt's to write.
export function explainParkedRow(
  row: { conversation_id: string; delivery_disposition_reason?: string },
  inFlight: boolean,
  repend: (holdReason: string) => void,
): void {
  const cause = resumeFailures.get(row.conversation_id)?.cause;
  if (cause && !inFlight && !row.delivery_disposition_reason) repend(cause);
}

// A message got through, or the session was torn down: start counting again,
// and send what waited behind the park.
export function clearResumeFailures(conversationId: string, log: (line: string) => void): void {
  const failed = resumeFailures.get(conversationId);
  if (!failed) return;
  clearTimeout(failed.wake);
  resumeFailures.delete(conversationId);
  if (failed.count < RESUME_PARK_AFTER) return;
  log(`UNPARKED: conv=${conversationId.slice(0, 12)}`);
  redrive?.();
}

// "Send anyway": the person read the screen a message was held on and chose
// to deliver it past the dialog check. The pending row carries the choice
// (delivery_force); each scan copies it here by message id, where the paste
// path reads it without a new parameter on every delivery route.
const forcedPastDialog = new Set<string>();

// The row's server time rides along (`row`): an answer that names no call of the agent's is judged by
// whether it was sent before the call that waits now opened (lateAnswer.ts). Newest 500 kept.
const sentAtOf = new Map<string, number>();

// A "Send again" message (lateAnswerResend): the words of a refused answer, which no key may ever stand for.
const lateResends = new Set<string>();

// When a person explicitly clicked Resend on a failed/unconfirmed row
// (pending_messages.user_retried_at): lets injectViaTmux release a stale local
// receipt once the transcript confirms the message never echoed.
const userRetriedAtOf = new Map<string, number>();

export function setForcedPastDialog(messageId: string, forced: boolean, row?: { created_at: number; client_id?: string; user_retried_at?: number }): void {
  if (forced) forcedPastDialog.add(messageId);
  else forcedPastDialog.delete(messageId);
  if (!row) return;
  if (isLateAnswerResend(row.client_id)) lateResends.add(messageId);
  else lateResends.delete(messageId);
  if (typeof row.user_retried_at === "number") userRetriedAtOf.set(messageId, row.user_retried_at);
  else userRetriedAtOf.delete(messageId);
  sentAtOf.delete(messageId);
  sentAtOf.set(messageId, rowSentAt(row));
  if (sentAtOf.size > 500) {
    const oldest = sentAtOf.keys().next().value!;
    sentAtOf.delete(oldest);
    lateResends.delete(oldest);
    userRetriedAtOf.delete(oldest);
  }
}

export function userRetriedAt(messageId: string | undefined): number | undefined {
  return messageId ? userRetriedAtOf.get(messageId) : undefined;
}

// Server `user_retried_at` stamps already honored to bypass `injectedMessageTs`
// dedup: comparing server stamps to server stamps avoids clock-skew loops.
const honoredDedupRetries = new Map<string, number>();

export function consumeUserRetryDedup(messageId: string, retriedAt: number | undefined): boolean {
  if (typeof retriedAt !== "number" || (honoredDedupRetries.get(messageId) ?? -1) >= retriedAt) return false;
  honoredDedupRetries.set(messageId, retriedAt);
  if (honoredDedupRetries.size > 500) honoredDedupRetries.delete(honoredDedupRetries.keys().next().value!);
  return true;
}

/**
 * When a pending row's message was written. `created_at` is when the server took it, and a phone that was
 * offline hands its answers over on reconnect, all of them "just now". The apps name a message after the
 * moment it was written (`optimistic_<ms>_...`, appendOptimisticMessage), so the earlier of the two counts.
 */
export function rowSentAt(row: { created_at: number; client_id?: string }): number {
  const written = /^optimistic_(\d{13})_/.exec(row.client_id ?? "")?.[1];
  return written ? Math.min(Number(written), row.created_at) : row.created_at;
}

export function answerSentAt(messageId: string | undefined): number | undefined {
  return messageId ? sentAtOf.get(messageId) : undefined;
}

/** Whether this pending row is a "Send again" of a refused answer: it goes in as text, never as a key. */
export function isLateResend(messageId: string | undefined): boolean {
  return !!messageId && lateResends.has(messageId);
}

export function isForcedPastDialog(messageId: string | undefined): boolean {
  return !!messageId && forcedPastDialog.has(messageId);
}

// A message a machine sent (the PR-merged wake, a scheduled task, a `cast send`,
// any program's queue row: no `human` on the pending row, which the server sets)
// must not answer a question the agent asked the person. Same route as the
// forced mark: each scan records it by message id, and the SDK delivery reads it.
const machineSent = new Set<string>();

export function setMachineSent(messageId: string, machine: boolean): void {
  if (machine) machineSent.add(messageId);
  else machineSent.delete(messageId);
}

export function isMachineSent(messageId: string | undefined): boolean {
  return !!messageId && machineSent.has(messageId);
}
