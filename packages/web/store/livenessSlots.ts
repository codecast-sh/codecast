// What each inbox feed last said, kept per scope, and the one question asked of
// it from outside the digest compare: does a running feed carry this session?
import type { InboxBucket, InboxTally, InboxTruncation, WorkState } from "@codecast/shared/contracts";

// One stamped row from the overlay payload: the server's placement of a
// projection MEMBER. Stored per scope in sessionsProjection, NEVER on the
// session row.
export type InboxProjectionStamp = {
  bucket: InboxBucket;
  work_state: WorkState;
  asking: boolean;
  below_fold: boolean;
  // A client recompute scheduling hint and payload staleness signal; the
  // stale_bucket twin is never rendered.
  bucket_stale_at: number | null;
  stale_bucket: InboxBucket | null;
};

export type SessionsProjectionSlot = {
  // The payload's projection version — compared against the client's own
  // INBOX_PROJECTION_VERSION before any diff (deploy skew = silence + metric).
  v: number;
  // The payload's epoch: the compare evaluates the shared module AT this clock.
  epoch: number;
  // Receipt time on the monotonic clock — payload age for the compare gates.
  receivedAtMono: number;
  tally: { shown: InboxTally; folded: InboxTally };
  set_digest: string | null;
  truncated: InboxTruncation[];
  stamps: Record<string, InboxProjectionStamp>;
  /** Rows the payload carried facts for without a stamp (a shown lead's live workers). */
  unstamped?: Record<string, true>;
};

/** None of the named feeds carries this session. False until the first of them, the personal one, has arrived. */
export function slotsLeaveOut(slots: Record<string, SessionsProjectionSlot>, running: readonly string[], id: string): boolean {
  return !!slots[running[0]] && !running.some((scope) => slots[scope]?.stamps[id] || slots[scope]?.unstamped?.[id]);
}
