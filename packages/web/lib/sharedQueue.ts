// The shared queue as the web reads it: every message waiting to go into a
// session, from whoever sent it, in the order the session will take them.
// The rows live in one place, the conversation's pending status row
// (pendingMessageStatus[convId].inflight, from getConversationPendingMessage);
// these are pure reads and the optimistic edits the store's reorder and
// merge actions make on the draft, the same rules the server applies
// (convex/lib/sessionQueue, pendingMessages.mergeQueuedForUser).
import { formatJointMessage, jointPartsOf, type JointPart } from "@codecast/shared/contracts/jointMessage";
import { isWaitingInQueue, queueAtBefore, queueOrder } from "@codecast/convex/convex/lib/sessionQueue";

export type QueueRow = {
  message_id: string;
  client_id?: string;
  created_at: number;
  queue_at?: number;
  status: string;
  delivery_status?: string;
  queued?: boolean;
  content: string;
  from_user_id?: string;
  from_name?: string;
  from_image?: string;
  /** Set on the draft while a cancel is on its way: the status the row had before the press. */
  cancelled_from?: string;
};

const asQueueRow = (r: QueueRow) => ({ ...r, _id: r.message_id });

/** The rows still in line (in order), from a pending status row. */
export function queueRowsOf(status: { inflight?: QueueRow[] } | null | undefined): QueueRow[] {
  return (status?.inflight ?? []).filter((r) => r.status !== "cancelled" && r.status !== "delivered");
}

/** Whether a row can still be moved or merged: waiting, not being handed to the session. */
export function canSteer(row: QueueRow): boolean {
  return isWaitingInQueue(asQueueRow(row));
}

/** The queue with one row moved directly before `beforeId` (or to the end), unchanged when it may not move there. */
export function reorderQueueRows(rows: QueueRow[], messageId: string, beforeId: string | null): QueueRow[] {
  const moving = rows.find((r) => r.message_id === messageId);
  if (!moving || !canSteer(moving)) return rows;
  const rest = rows.filter((r) => r !== moving);
  const at = queueAtBefore(rest.map(asQueueRow), beforeId);
  if (at === null) return rows;
  return [...rest, { ...moving, queue_at: at }].sort((a, b) => queueOrder(a) - queueOrder(b));
}

/** The queue with two waiting rows folded into the earlier one as a joint turn. */
export function mergeQueueRows(rows: QueueRow[], messageId: string, intoId: string): QueueRow[] {
  const a = rows.find((r) => r.message_id === messageId);
  const b = rows.find((r) => r.message_id === intoId);
  if (!a || !b || a === b || !canSteer(a) || !canSteer(b)) return rows;
  const [keep, absorb] = queueOrder(a) <= queueOrder(b) ? [a, b] : [b, a];
  const content = formatJointMessage([...partsOf(keep), ...partsOf(absorb)]);
  return rows.filter((r) => r !== absorb).map((r) => (r === keep ? { ...r, content } : r));
}

/** A row's words as named parts, for display and merging. */
export function partsOf(row: QueueRow): JointPart[] {
  return jointPartsOf(row.content, row.from_name ?? "Someone");
}

/** Held for the end of the agent's turn ("Queue for later"). */
export function isHeldForTurnEnd(row: QueueRow): boolean {
  return row.status === "held" && !!row.queued;
}

/** The shared queue above the composer: rows held for the end of the turn. A row someone sends now leaves it for the transcript. */
export function heldQueueRowsOf(status: { inflight?: QueueRow[] } | null | undefined): QueueRow[] {
  return queueRowsOf(status).filter(isHeldForTurnEnd);
}

/**
 * A push of status rows with each row this store already let go ("Send now")
 * or took out ("Take it out of the queue") kept that way. The server moves a
 * queued row from held to pending once and never back (only an insert writes
 * "held"), and a cancel only ends a row, so a push that still gives a row the
 * status it had before the press was computed before the press reached the
 * server: the row stays out of the line rather than jumping back into it
 * until the server answers. A push saying anything else for the row (or
 * dropping it) is newer, and wins.
 */
export function carryReleasedQueueRows<T extends { _id?: string; inflight?: QueueRow[] }>(
  incoming: T[],
  current: Record<string, { inflight?: QueueRow[] } | undefined> | undefined,
): T[] {
  if (!current || !Array.isArray(incoming)) return incoming;
  return incoming.map((row) => {
    const held = row?._id ? current[row._id]?.inflight : undefined;
    if (!held?.length || !row.inflight?.length) return row;
    const local = new Map(held.filter((r) => r.cancelled_from !== undefined || (r.queued && r.status !== "held")).map((r) => [r.message_id, r]));
    if (local.size === 0) return row;
    let changed = false;
    const inflight = row.inflight.map((r) => {
      const mine = local.get(r.message_id);
      if (!mine) return r;
      if (mine.cancelled_from !== undefined) {
        if (r.status !== mine.cancelled_from) return r;
        changed = true;
        return { ...r, status: "cancelled", cancelled_from: mine.cancelled_from };
      }
      if (!isHeldForTurnEnd(r)) return r;
      changed = true;
      return { ...r, status: mine.status };
    });
    return changed ? { ...row, inflight } : row;
  });
}

type RowRef = { messageId?: string; clientId?: string };
const matches = (r: QueueRow, ref: RowRef) =>
  (!!ref.messageId && r.message_id === ref.messageId) || (!!ref.clientId && r.client_id === ref.clientId);

/** "Take it out of the queue" on the draft: the row leaves the line in place, remembering where it stood. */
export function cancelQueueRow(rows: QueueRow[] | undefined, ref: RowRef): void {
  for (const r of rows ?? []) {
    if (!matches(r, ref) || r.status === "cancelled" || r.status === "delivered") continue;
    r.cancelled_from = r.status;
    r.status = "cancelled";
  }
}

/** A refused cancel: the row it took out back in its place, with the status it had. */
export function uncancelQueueRow(rows: QueueRow[] | undefined, ref: RowRef): void {
  for (const r of rows ?? []) {
    if (!matches(r, ref) || r.cancelled_from === undefined) continue;
    r.status = r.cancelled_from;
    delete r.cancelled_from;
  }
}

/** A refused "Send now": the rows it let go back in the line, until the server says otherwise. */
export function rehold(rows: QueueRow[] | undefined): void {
  for (const r of rows ?? []) if (r.queued && r.status === "pending") r.status = "held";
}
