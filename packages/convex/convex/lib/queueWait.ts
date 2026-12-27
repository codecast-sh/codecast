// conversations.pending_since and person_waiting_since: since when a session's
// machine has had a message to deliver, and since when it has had one a person
// wrote. The inbox reads both off the row (shared contracts/machineWait.ts): a
// session only machines wait on keeps what it declared while its machine does
// not serve it, one a person waits on is theirs to see, and the line for a
// machine says how long the longest wait is.
//
// The clock is the machine's, never the message's age: it runs only while the
// machine may deliver the message (canDeliverPendingMessage).
//   - A plain send, a trigger's run, a message for a session that is stopped,
//     snoozed or whose priority is paused: deliverable at once, so from the send.
//   - A held row (a deferred note, "Queue for later"): from its release.
//   - A stopped or unconfirmed row a person sends again: from then.
//   - A retry of a failed delivery: the first clock runs on, or a machine that
//     keeps failing would never read as stuck.
//   - A session waiting to start, being placed or moved, or stopped for safety
//     (serverHolds): from when that ends.
//   - A session or its queue handed to another machine or seat: from the
//     handover, since the new one had nothing to deliver before it.
//
// Kept true by makeQueueWaitDb, which every wrapped mutation's db passes
// through (functions.ts), because has_pending_messages is written in ten places:
//   - the flag going up stamps pending_since from the queue, once;
//   - the flag coming down clears both;
//   - a person's message joining the queue stamps person_waiting_since;
//   - a message leaving the queue while others wait moves both on, so a busy
//     queue that keeps draining never reads as one long wait.
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { isConversationSafetyBlocked } from "../conversationSafety";

/** The statuses clearHasPendingIfQuiet counts as still in flight. */
const WAITING_STATUSES = ["pending", "injected"] as const;
/** Rows read per status. A message past it is not seen until the queue drains to it. */
const QUEUE_SCAN = 50;
/** A reason can name a path; the inbox row carries no more of it than this. */
const HOLD_REASON_MAX = 200;

/** The statuses a row can still go to a machine from, now or after a retry or release. */
export const DELIVERABLE_LATER = ["pending", "held", "injected", "failed", "undeliverable"] as const;
/** pendingMessageWrites.UNOWNED_TARGET_DEVICE, spelled out: importing it here would put that module behind every entry (entryClosure.test.ts). */
const UNOWNED_TARGET = "none";
/** The machine a conversation's messages are stamped for. */
export const targetDeviceOf = (conv: { owner_device_id?: string | null }): string => conv.owner_device_id || UNOWNED_TARGET;

/** The server keeps every machine from this session's queue (canDeliverPendingMessage's own refusals). */
const serverHolds = (conv: any): boolean =>
  conv.start_queue_key !== undefined || conv.cloud_placement === "pending" || !!conv.migration ||
  conv.execution_protocol_state === "legacy-quiescing" || isConversationSafetyBlocked(conv);
/** The fields that rule and the machine read. */
const QUEUE_FIELDS = ["owner_device_id", "start_queue_key", "cloud_placement", "migration", "execution_protocol_state", "pending_api_error_kind", "session_error"];

/** The write opens the session's queue to a machine that could not deliver it before. */
const opensQueue = (before: any, after: any): boolean =>
  (before.owner_device_id ?? null) !== (after.owner_device_id ?? null) || (serverHolds(before) && !serverHolds(after));

/** A row nobody was trying to deliver, which a write now makes pending. */
const wasParked = (row: any): boolean =>
  row.status === "held" || row.status === "cancelled" || (row.status === "failed" && row.delivery_disposition_reason === UNCONFIRMED_DELIVERY_REASON);

const waitingFrom = (row: any, conv: any): number => Math.max(row.deliverable_at ?? row.created_at, conv.queue_opened_at ?? 0);
const orderOf = (row: any): number => row.queue_at ?? row.created_at ?? row._creationTime ?? 0;

/** Why a waiting row is held. One typed in and awaiting its echo is no longer held. */
export const holdOf = (row: any): string | undefined =>
  row.paste_verified_at === undefined ? row.delivery_disposition_reason?.slice(0, HOLD_REASON_MAX) || undefined : undefined;

/** The hold reason the daemon wrote on the head waiting row, or undefined when
 *  the head row is unheld. Mirrors sessionQueue.byQueueOrder without pulling
 *  extra modules into every Convex entry closure. */
function holdReasonOf(rows: any[]): string | undefined {
  if (!rows.length) return undefined;
  const pending = rows.filter((r) => r.status === "pending");
  const pool = pending.length ? pending : rows;
  let head = pool[0];
  for (let i = 1; i < pool.length; i++) if (orderOf(pool[i]) < orderOf(head)) head = pool[i];
  return holdOf(head);
}

/** Queue wait stamps and head hold reason, read from the queue. */
async function waitsOf(db: any, conv: any): Promise<{ pending_since?: number; person_waiting_since?: number; pending_hold_reason?: string }> {
  const rows: any[] = (await Promise.all(WAITING_STATUSES.map((status) =>
    db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id as Id<"conversations">).eq("status", status)).take(QUEUE_SCAN)))).flat();
  const oldest = (of: any[]) => (of.length ? Math.min(...of.map((r) => waitingFrom(r, conv))) : undefined);
  return { pending_since: oldest(rows), person_waiting_since: oldest(rows.filter((r) => r.human === true)), pending_hold_reason: holdReasonOf(rows) };
}

export function makeQueueWaitDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const is = (table: string, id: any) => !!rawDb.normalizeId(table, String(id));

  const syncHold = async (conversationId: Id<"conversations">, hintHasHold: boolean) => {
    const conv = await rawDb.get(conversationId);
    if (!conv || (!hintHasHold && conv.pending_hold_reason === undefined)) return;
    const waits = await waitsOf(rawDb, conv);
    if (waits.pending_hold_reason !== conv.pending_hold_reason) {
      await db.patch(conv._id, { pending_hold_reason: waits.pending_hold_reason });
    }
  };

  const personJoined = async (row: any) => {
    const conv = row && (await rawDb.get(row.conversation_id));
    if (!conv) return;
    const next: Record<string, number | string | undefined> = {};
    if (row.human === true && conv.person_waiting_since === undefined) next.person_waiting_since = waitingFrom(row, conv);
    // A daemon writes the same reason again and again while the cause stands.
    if (holdOf(row) !== conv.pending_hold_reason) {
      const waits = await waitsOf(rawDb, conv);
      if (waits.pending_hold_reason !== conv.pending_hold_reason) next.pending_hold_reason = waits.pending_hold_reason;
    }
    if (Object.keys(next).length) await db.patch(conv._id, next);
  };

  const left = async (row: any) => {
    const conv = row && (await rawDb.get(row.conversation_id));
    if (!conv || (conv.pending_since === undefined && conv.person_waiting_since === undefined && conv.pending_hold_reason === undefined)) return;
    const waits = await waitsOf(rawDb, conv);
    const next: Record<string, number | string | undefined> = {};
    // An empty queue is the flag's to clear.
    if (conv.pending_since !== undefined && waits.pending_since !== undefined && waits.pending_since !== conv.pending_since) next.pending_since = waits.pending_since;
    if (row.human === true && waits.person_waiting_since !== conv.person_waiting_since) next.person_waiting_since = waits.person_waiting_since;
    if (waits.pending_hold_reason !== conv.pending_hold_reason) next.pending_hold_reason = waits.pending_hold_reason;
    if (Object.keys(next).length) await db.patch(conv._id, next);
  };

  // Each message carries the machine it was queued for, and a daemon reads its
  // own by that stamp (lib/deliverableRead.ts). A session that changes machine
  // takes its waiting messages along: left on the old stamp, they are found
  // only among the account's 50 oldest, so behind any backlog the new machine
  // never sees them (five sessions moved off a dead Mac, 2026-12-23). Every row
  // is read, as rehomeUndeliveredMessages does: a cut would strand the rest.
  // Pending rows also drop the previous machine's hold reason/screen so the new
  // machine gets a clean delivery attempt.
  const restampQueue = async (id: Id<"conversations">, owner: string | undefined) => {
    const target = targetDeviceOf({ owner_device_id: owner });
    for (const status of DELIVERABLE_LATER) {
      const rows: any[] = await rawDb.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).collect();
      for (const waiting of rows) {
        const dropHold = status === "pending" && (waiting.delivery_disposition_reason !== undefined || waiting.delivery_hold_screen !== undefined);
        if (waiting.target_device_id !== target || dropHold) {
          await db.patch(waiting._id, {
            target_device_id: target,
            ...(dropHold ? { delivery_disposition_reason: undefined, delivery_hold_screen: undefined } : {}),
          });
        }
      }
    }
  };

  const patchConversation = async (id: Id<"conversations">, fields: any) => {
    if ("owner_device_id" in fields) {
      const before = await rawDb.get(id);
      if (before && (before.owner_device_id ?? null) !== (fields.owner_device_id ?? null)) await restampQueue(id, fields.owner_device_id);
    }
    if (fields.has_pending_messages === false) return db.patch(id, { ...fields, pending_since: undefined, person_waiting_since: undefined, pending_hold_reason: undefined });
    const conv = await rawDb.get(id);
    if (!conv || !(fields.has_pending_messages ?? conv.has_pending_messages)) return db.patch(id, fields);
    const opened = opensQueue(conv, { ...conv, ...fields }) ? { queue_opened_at: Date.now() } : {};
    if (conv.pending_since !== undefined && !("queue_opened_at" in opened)) return db.patch(id, fields);
    return db.patch(id, { ...fields, ...opened, ...(await waitsOf(rawDb, { ...conv, ...opened })) });
  };

  // A delay notice is itself queued and can wait longer than the send.
  // Retire it in the delivery transaction, whichever path confirmed arrival.
  // A resume marks the notice injected before it starts the process. Cancel
  // future attempts until paste is verified, leaving binding-owned rows alone.
  const withdrawNotice = async (send: any) => {
    const notice = await rawDb.get(send.sender_notice_id);
    if (!notice || !["pending", "injected", "failed"].includes(notice.status)) return;
    if (notice.paste_verified_at !== undefined || notice.delivery_protocol_version !== undefined) return;
    if (notice.human || notice.conversation_id !== send.from_conversation_id) return;
    await db.patch(notice._id, { status: "cancelled" });
    const sender = await rawDb.get(notice.conversation_id);
    if (!sender) return;
    const waits = await waitsOf(rawDb, sender);
    await db.patch(sender._id, { ...waits, has_pending_messages: waits.pending_since !== undefined });
  };

  const patchMessage = async (id: any, fields: any) => {
    const before = await rawDb.get(id);
    const moved = !!before && fields.conversation_id !== undefined && fields.conversation_id !== before.conversation_id;
    const joins = !!before && (moved || (fields.status === "pending" && wasParked(before)));
    // A row carried to another session is that session's machine's to deliver.
    const seat = moved ? await rawDb.get(fields.conversation_id as Id<"conversations">) : null;
    const res = await db.patch(id, { ...fields, ...(joins ? { deliverable_at: Date.now() } : {}), ...(seat ? { target_device_id: targetDeviceOf(seat) } : {}) });
    if (fields.status === "delivered" && before?.sender_notice_id && before.status !== "delivered") {
      await withdrawNotice(before);
    }
    if (moved) await left(before);
    const row = await rawDb.get(id);
    if (row?.status === "pending" && (moved || fields.status === "pending")) await personJoined(row);
    // A kill cancels a queue row by row and then clears the flag, so a
    // cancelled machine message moves nothing on its own — unless it carried
    // a daemon hold, in which case pending_hold_reason must follow the new head.
    else if (fields.status === "delivered" || (fields.status === "cancelled" && row?.human === true)) await left(row);
    else if (row && (fields.status === "cancelled" || "delivery_disposition_reason" in fields || "queue_at" in fields || fields.paste_verified_at !== undefined)) {
      await syncHold(row.conversation_id, row.delivery_disposition_reason !== undefined || before?.delivery_disposition_reason !== undefined);
    }
    return res;
  };

  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "pending_messages" && doc?.status === "pending") await personJoined(doc);
      return id;
    },
    async patch(id: any, fields: any) {
      const queueMoves = !!fields && (typeof fields.has_pending_messages === "boolean" || QUEUE_FIELDS.some((f) => f in fields));
      if (queueMoves && is("conversations", id)) return patchConversation(id as Id<"conversations">, fields);
      const messageMoves = !!fields && (
        ["pending", "delivered", "cancelled"].includes(fields.status)
        || fields.conversation_id !== undefined
        || "delivery_disposition_reason" in fields
        || "queue_at" in fields
        || fields.paste_verified_at !== undefined
      );
      if (messageMoves && is("pending_messages", id)) return patchMessage(id, fields);
      return db.patch(id, fields);
    },
    replace: (...args: any[]) => db.replace(...args),
    delete: (...args: any[]) => db.delete(...args),
  };
}
