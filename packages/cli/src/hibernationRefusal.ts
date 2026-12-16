// Why a session must not be parked: the gates every hibernation park applies,
// a pane's and an SDK host's alike, past the pure policy (hibernationBlockReason).
// Each reads only the candidate and the facts its io answers, so the pass, `cast
// hibernate` and the tests all judge through the one function.

import { isLoopFresh } from "@codecast/shared/contracts";
import { hibernationBlockReason, type HibernationCandidate } from "./hibernation.js";
import type { ConversationLifecycle } from "./syncService.js";

/** The facts the gates read. The daemon's HibernationPassIo extends it. */
export type HibernationGateIo = {
  askSidecarMtimeMs(sessionId: string): Promise<number | null>;
  transcriptLastRealMs(sessionId: string): Promise<number | null>;
  lifecycle(conversationId: string, sessionId: string): Promise<ConversationLifecycle | null>;
  /** False when the session runs inside another session's process tree. */
  canReapPidTree(sessionId: string): boolean | Promise<boolean>;
  /** True when work is reaching this session right now. Read again at the kill. */
  deliveryActive(sessionId: string, conversationId: string | undefined): boolean;
  now(): number;
};

/**
 * Whether an AskUserQuestion is still waiting on the user, judged by ORDERING
 * rather than existence.
 *
 * The sidecar is written when the question is asked and is NEVER deleted —
 * readAskUserQuestionInput copes via a 5-minute mtime window, and this machine
 * has 123 of them going back to June. So "a sidecar exists" is nearly meaningless
 * (it blocked 5 of 23 stuck panes here, 3 of whose questions were answered weeks
 * ago) and gets monotonically worse as sessions accumulate one each — it would
 * quietly retire this escape hatch altogether.
 *
 * Ordering is the honest signal: answering a question flushes the buffered turn
 * AND appends the user's answer, so the transcript gains a message NEWER than the
 * sidecar. A sidecar newer than the last real message therefore means the
 * question was asked and nothing has happened since — still pending. On the same
 * 23 panes this correctly protects exactly 2, both genuinely abandoned mid-question.
 *
 * KNOWN INERT SHAPES — strictly better than the pane regex alone, but not total:
 *   - a stale sidecar from an ANSWERED earlier question masks a LATER pending one
 *     whose own write never happened: codecast-status.sh skips the write when the
 *     tool_input carries an empty `questions` array (statusHook.ts), and the hook
 *     can also lose it to its own timeout. The mask reads as "pending" — the SAFE
 *     direction (we decline to reap), so it costs a leaked pane, not a killed
 *     question.
 *   - a session running WITHOUT the codecast status hook writes no sidecar at all,
 *     so it has no protection here beyond the pane classifier.
 * Closing either needs a signal the agent emits unconditionally while blocked;
 * the sidecar is the best one that exists today.
 */
export function askUserQuestionStillPending(
  sidecarMtimeMs: number | null,
  lastRealTimestampMs: number | null,
): boolean {
  if (sidecarMtimeMs === null) return false;
  if (lastRealTimestampMs === null) return true; // can't order them → assume pending
  return sidecarMtimeMs > lastRealTimestampMs;
}

/**
 * Why this session must keep its pane, or null when it may be parked. The pure
 * rules first (hibernationBlockReason, free), then the gates that cost a stat,
 * a transcript tail, an index lookup or a Convex round trip.
 *
 * One function for both callers on purpose. `cast hibernate` is an explicit
 * human gesture, which excuses the SIZE of the fleet as a reason to park — it
 * never excuses parking a session that is mid-turn, watched by a human, holding
 * a live subagent, or borrowing a parent's process, because those kill work the
 * person asking did not mean to kill.
 */
export async function hibernationRefusalReason(cand: HibernationCandidate, io: HibernationGateIo): Promise<string | null> {
  const blocked = hibernationBlockReason(cand);
  if (blocked) return blocked;

  const sidecarMtimeMs = await io.askSidecarMtimeMs(cand.sessionId);
  if (sidecarMtimeMs !== null) {
    const lastRealMs = await io.transcriptLastRealMs(cand.sessionId);
    if (askUserQuestionStillPending(sidecarMtimeMs, lastRealMs)) return "pending-question";
  }
  if (!cand.conversationId) return "conversation-unknown";
  const lifecycle = await io.lifecycle(cand.conversationId, cand.sessionId);
  if (!lifecycle) return "lifecycle-unknown";
  if (lifecycle.hideStateKnown !== true || lifecycle.source !== "lifecycle") return "lifecycle-degraded";
  if (!lifecycle.status || !["active", "completed"].includes(lifecycle.status)) return "lifecycle-unknown";
  if (lifecycle.inboxPinnedAt === undefined || lifecycle.hasPendingMessages === undefined) return "lifecycle-degraded";
  if (lifecycle.inboxPinnedAt !== null) return "pinned";
  if (lifecycle.hasPendingMessages !== false) return "pending-messages";
  // An armed /loop wakeup is a timer inside the agent process. Parking the pane
  // kills it, and nothing resumes a parked session when it comes due, so the
  // loop would silently stop. A server too old to say counts as unknown.
  if (lifecycle.loopState === undefined) return "lifecycle-degraded";
  if (lifecycle.loopState && isLoopFresh(lifecycle.loopState, io.now())) return "loop-armed";
  // A borrowed process means the pane belongs to a parent. Killing the tree
  // would kill the parent on the child's behalf.
  if (!await io.canReapPidTree(cand.sessionId)) return "borrowed-process";
  // The delivery facts came from a snapshot taken before the gates above, and
  // each gate can wait seconds on a stat, a transcript tail and a Convex round
  // trip. A message that started delivering inside that window is already
  // marked delivered, so read the facts again in the instant before the kill.
  if (io.deliveryActive(cand.sessionId, cand.conversationId)) return "in-flight-messages";
  return null;
}
