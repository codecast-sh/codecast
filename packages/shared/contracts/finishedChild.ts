import { waitReachedPeople } from "./inboxMembership";
import type { OwnersModelRow } from "./inboxMembership";

/** What says whether a released subagent is finished: the agent's pin, what it took on since, and the owners' changes. */
export interface FinishedChildFacts extends OwnersModelRow {
  thread_state_status?: string | null;
  thread_state_at?: number | null;
  /** The machine's turn it took after its done pin, while that turn runs (convex lib/pinReopened). */
  pin_reopened_at?: number | null;
  has_pending_messages?: boolean | null;
  last_turn_origin?: string | null;
  /** When someone last changed its owners; a release its parent's end brought leaves it. */
  owners_changed_at?: number | null;
  parent_released_at?: number | null;
}

/** A subagent its parent's end released, and which is finished: its done pin
 *  stands, no turn has reopened it and no message waits to, no person opened
 *  its latest turn, and no wait of its own reached anyone. Its process often
 *  heartbeats on until it exits, and a dead parent's finished reviewers used
 *  to fill their starter's inbox. A machine's turn that ended with no new pin
 *  leaves the done pin standing (rowPinCarried). One a person released or
 *  wrote to is theirs, its answer to read. The server's nested window filters
 *  by the same facts (convex computeInboxSessions). */
export function finishedChild(row: FinishedChildFacts): boolean {
  return row.thread_state_status === "done"
    && row.thread_state_at != null
    && row.pin_reopened_at == null
    && !row.has_pending_messages
    && row.last_turn_origin !== "person"
    && (row.owners_changed_at ?? 0) < (row.parent_released_at ?? 0)
    && !waitReachedPeople(row);
}
