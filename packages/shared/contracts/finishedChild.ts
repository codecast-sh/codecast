import { waitReachedPeople } from "./inboxMembership";
import type { OwnersModelRow } from "./inboxMembership";

// How much later than the pin a turn must open to answer it. A person's message takes the pin down
// (convex lib/userSend personTurnAnswersPinPatch): the message's time is the
// machine's clock and the pin's the server's, and a daemon can sync the message
// the agent answered by pinning after the pin. Taking the pin down is not
// trusting it: the classifier compares strictly (rowPinPredatesTurn).
export const PIN_TURN_SLACK_MS = 10_000;

/** What says whether a released subagent is finished: the agent's pin, the latest turn, and the owners' changes. */
export interface FinishedChildFacts extends OwnersModelRow {
  thread_state_status?: string | null;
  thread_state_at?: number | null;
  last_turn_at?: number | null;
  last_turn_origin?: string | null;
  /** When someone last changed its owners; a release its parent's end brought leaves it. */
  owners_changed_at?: number | null;
  parent_released_at?: number | null;
}

/** A subagent its parent's end released, and which is finished: its done pin is
 *  its word on the latest turn, no person opened that turn, and no wait of its
 *  own reached anyone. Its process often heartbeats on until it exits, and a
 *  dead parent's finished reviewers used to fill their starter's inbox. A turn
 *  opened after the pin is work again, past the slack: a harness notice lands
 *  milliseconds after the pin (rowPinCarried). One a person released or wrote
 *  to is theirs, its answer to read. The server's nested window filters by the
 *  same facts (convex computeInboxSessions). */
export function finishedChild(row: FinishedChildFacts): boolean {
  return row.thread_state_status === "done"
    && row.thread_state_at != null
    && (row.last_turn_at ?? 0) <= row.thread_state_at + PIN_TURN_SLACK_MS
    && row.last_turn_origin !== "person"
    && (row.owners_changed_at ?? 0) < (row.parent_released_at ?? 0)
    && !waitReachedPeople(row);
}
