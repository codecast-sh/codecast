/** What an answer writes on a decision: the server takes or drops them together. */
export const DECISION_ANSWER_FIELDS: readonly string[] = ["status", "answer_index", "answer_text", "answer_json", "resolved_at", "answered_by"];

// The locks a write's acknowledgement settles: the fields an owners change
// paints (sessionOwnersSlice applySessionOwners: the owners read's facts and
// the inbox row's stamps), and every field a priority control paints
// (prioritiesSlice: a move's places on the owner's other rows, which the
// server computes over rows this window may not hold, and done stamps on the
// server's clock), every field a code change edit paints (codeChangesSlice: its
// words as the server trims them, and stamps on the server's clock), and a decision's answer (store answerDecisionDraft, whichever
// action gave it): the server
// drops an answer that comes late, after the decision settled on another rail
// (convex guardClientResolution), so its answer on record is the truth, never
// the late pick this window painted, and Delete now's answer (store temporaryDelete settleDeleteNowAnswer): the hiding it paints is
// stamped on this client's clock and the phase it paints is the countdown's, so neither sees an echo, and a lock held to
// the end would keep a session hidden through a refusal or a revival by a new message. The acknowledgement (inboxStore settleAckedLocks) marks each
// lock the write planted `acked`, and the first server value applied to that
// field after the ack retires it (store syncProtocol), the exact echo or not:
// the server had the change by then, so its answer is the truth (someone
// else's change at the same moment, a follower's, a leave sent offline). A
// value the store saw before the ack is not put back: a feed that batches
// its pushes can still hold the newer answer. The exception is a decision the
// store already saw settled for good: the server dropped this answer and wrote
// nothing, so no push follows, and the answer seen is the one that lands
// (inboxStore lateAnswerDropped). A lock that never hears its
// acknowledgement (a window that closed) is bounded like a triage lock
// (HIDDEN_OVERRIDE_SETTLE_MS; releaseSettledFieldLocks and the owners read's apply).
//
// currentUser.model_preferences (store setModelPreference) is the same case: the
// write is an operation the server applies to the row it holds, so a device
// whose row was behind gets a merged list back, never the one it painted, and
// the merged list is the truth. Its lock is a singleton's (currentUser::field).
export const ACK_SETTLED_LOCK_FIELDS: Readonly<Record<string, readonly string[] | "every">> = {
  sessionOwners: ["people_ids", "role", "parent_session", "released_parent", "released_role"],
  // An adopt's parent link and stamp too: the server's adopted_at is its own clock.
  sessions: ["owned_by_me", "implicit_owner", "org_role_id", "owner_session_id", "parent_conversation_id", "adopted_at", "parent_released_at", "owners_changed_at", "temporary_expired_at"],
  conversations: ["temporary_expired_at"],
  temporarySessions: ["phase"],
  priorities: "every",
  codeChanges: "every",
  currentUser: ["model_preferences"],
  sessionDecisions: DECISION_ANSWER_FIELDS,
};

/** Whether a pending key (`store:id:field`) names a lock its write's acknowledgement settles. */
export function isAckSettledLockKey(key: string): boolean {
  const storeAt = key.indexOf(":");
  const fieldAt = key.lastIndexOf(":");
  if (storeAt < 0 || fieldAt <= storeAt) return false;
  const fields = ACK_SETTLED_LOCK_FIELDS[key.slice(0, storeAt)];
  return fields === "every" || !!fields?.includes(key.slice(fieldAt + 1));
}
