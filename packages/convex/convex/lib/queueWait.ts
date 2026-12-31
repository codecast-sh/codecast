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
//   - A held row (a deferred note, a stop and send): from its release.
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
//
// conversations.send_held rides beside them: why the daemon holds a queued
// message on a screen only a person can clear (an agent's sign-in, a dialog).
// The reason lives on the pending row, which the inbox does not read, so a
// first message held at a sign-in read as working for a day (ct-118693).
// conversations.pending_hold_reason is the same for a hold with no screen (the
// folder is missing, the agent is not installed), which no answer in the
// terminal ends (ct-119865). A session has one of the two at most.
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";
import { UNREADABLE_SCREEN_HOLD_REASON } from "@codecast/shared/contracts/deliveryHold";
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

// Clear a conversation's has_pending_messages flag once nothing is still in flight — no
// `pending` and no `injected` message remains. Every terminal transition (delivered, cancelled)
// funnels through here so the flag, and therefore the inbox "Working" bucket, can never drift
// from the actual message state.
export async function clearHasPendingIfQuiet(
  ctx: { db: any },
  conversationId: Id<"conversations">
): Promise<void> {
  const remainingPending = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "pending")
    )
    .first();
  if (remainingPending) return;
  const remainingInjected = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversationId).eq("status", "injected")
    )
    .first();
  if (!remainingInjected) {
    // Legacy cleanup can encounter a pending row whose conversation was
    // already removed. The terminal message transition is still valid; there
    // is simply no denormalized conversation flag left to clear.
    const conversation = await ctx.db.get(conversationId);
    if (!conversation) return;
    await ctx.db.patch(conversationId, { has_pending_messages: false });
  }
}

/** The messages still in flight, oldest rows first in each status. */
const queueOf = async (db: any, conv: any): Promise<any[]> =>
  (await Promise.all(WAITING_STATUSES.map((status) =>
    db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id as Id<"conversations">).eq("status", status)).take(QUEUE_SCAN)))).flat();

/** Both stamps, read from the queue. */
async function waitsOf(db: any, conv: any): Promise<{ pending_since?: number; person_waiting_since?: number }> {
  const rows = await queueOf(db, conv);
  const oldest = (of: any[]) => (of.length ? Math.min(...of.map((r) => waitingFrom(r, conv))) : undefined);
  return { pending_since: oldest(rows), person_waiting_since: oldest(rows.filter((r) => r.human === true)) };
}

const isHeld = (row: any): boolean =>
  !!row && (WAITING_STATUSES as readonly string[]).includes(row.status) && row.paste_verified_at === undefined && !!row.delivery_disposition_reason;

/** Why the row waits on a screen the daemon read and will not type into. A hold
 *  with no screen (a turn's end, a cloud key) is not the terminal's. Every look
 *  the daemon takes marks the row injected before it pastes, so the hold stands
 *  until a paste is seen in the pane. */
const heldOnScreen = (row: any): string | undefined => (isHeld(row) && row.delivery_hold_screen ? row.delivery_disposition_reason : undefined);

/** Why the row waits for any other cause its daemon named. */
const heldOffScreen = (row: any): string | undefined => (isHeld(row) && !row.delivery_hold_screen ? row.delivery_disposition_reason.slice(0, HOLD_REASON_MAX) : undefined);

export function makeQueueWaitDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const is = (table: string, id: any) => !!rawDb.normalizeId(table, String(id));

  const personJoined = async (row: any) => {
    if (row?.human !== true) return;
    const conv = await rawDb.get(row.conversation_id);
    if (conv && conv.person_waiting_since === undefined) await db.patch(conv._id, { person_waiting_since: waitingFrom(row, conv) });
  };

  const left = async (row: any) => {
    const conv = row && (await rawDb.get(row.conversation_id));
    if (!conv || (conv.pending_since === undefined && conv.person_waiting_since === undefined)) return;
    const waits = await waitsOf(rawDb, conv);
    const next: Record<string, number | undefined> = {};
    // An empty queue is the flag's to clear.
    if (conv.pending_since !== undefined && waits.pending_since !== undefined && waits.pending_since !== conv.pending_since) next.pending_since = waits.pending_since;
    if (row.human === true && waits.person_waiting_since !== conv.person_waiting_since) next.person_waiting_since = waits.person_waiting_since;
    if (Object.keys(next).length) await db.patch(conv._id, next);
  };

  /** Both hold fields, read from the queue: a screen to answer comes before any other cause. */
  const holdsIn = async (conv: any): Promise<{ send_held?: string; pending_hold_reason?: string }> => {
    const rows = await queueOf(rawDb, conv);
    const send_held = rows.map(heldOnScreen).find(Boolean);
    return { send_held, pending_hold_reason: send_held ? undefined : rows.map(heldOffScreen).find(Boolean) };
  };

  // Another row may still be held when this one is let go, so the queue answers.
  const holdMoved = async (row: any, was: any) => {
    if (!isHeld(row) && !isHeld(was)) return;
    const reason = heldOnScreen(row);
    const before = heldOnScreen(was);
    // A screen mid-repaint or mid-boot reads as unreadable once; the second look counts.
    if (reason === UNREADABLE_SCREEN_HOLD_REASON && (before !== reason || row.status !== "pending")) return;
    const conv = await rawDb.get(row.conversation_id);
    if (!conv) return;
    const holds = reason ? { send_held: reason, pending_hold_reason: undefined } : await holdsIn(conv);
    if (conv.send_held !== holds.send_held || conv.pending_hold_reason !== holds.pending_hold_reason) await db.patch(conv._id, holds);
  };

  // Each message carries the machine it was queued for, and a daemon reads its
  // own by that stamp (lib/deliverableRead.ts). A session that changes machine
  // takes its waiting messages along: left on the old stamp, they are found
  // only among the account's 50 oldest, so behind any backlog the new machine
  // never sees them (five sessions moved off a dead Mac, 2026-12-23). Every row
  // is read, as rehomeUndeliveredMessages does: a cut would strand the rest.
  // What the old machine held them for says nothing about the new one.
  const restampQueue = async (id: Id<"conversations">, owner: string | undefined) => {
    const target = targetDeviceOf({ owner_device_id: owner });
    for (const status of DELIVERABLE_LATER) {
      const rows: any[] = await rawDb.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).collect();
      for (const waiting of rows) {
        const held = isHeld(waiting);
        if (waiting.target_device_id !== target || held) {
          await db.patch(waiting._id, { target_device_id: target, ...(held ? { delivery_disposition_reason: undefined, delivery_hold_screen: undefined } : {}) });
        }
      }
    }
  };

  const patchConversation = async (id: Id<"conversations">, fields: any) => {
    if ("owner_device_id" in fields) {
      const before = await rawDb.get(id);
      if (before && (before.owner_device_id ?? null) !== (fields.owner_device_id ?? null)) {
        await restampQueue(id, fields.owner_device_id);
        if (before.send_held !== undefined || before.pending_hold_reason !== undefined) fields = { ...fields, send_held: undefined, pending_hold_reason: undefined };
      }
    }
    if (fields.has_pending_messages === false) return db.patch(id, { ...fields, pending_since: undefined, person_waiting_since: undefined, send_held: undefined, pending_hold_reason: undefined });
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
    const holds = await holdsIn(sender);
    await db.patch(sender._id, { ...waits, ...holds, has_pending_messages: waits.pending_since !== undefined });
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
    if (moved) await holdMoved({ ...before, status: "moved" }, before);
    if (row) await holdMoved(row, before);
    if (row?.status === "pending" && (moved || fields.status === "pending")) await personJoined(row);
    // A kill cancels a queue row by row and then clears the flag, so a
    // cancelled machine message moves nothing on its own.
    else if (fields.status === "delivered" || (fields.status === "cancelled" && row?.human === true)) await left(row);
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
      const messageMoves = !!fields && (typeof fields.status === "string" || "delivery_hold_screen" in fields || "delivery_disposition_reason" in fields || fields.paste_verified_at !== undefined || fields.conversation_id !== undefined);
      if (messageMoves && is("pending_messages", id)) return patchMessage(id, fields);
      return db.patch(id, fields);
    },
    replace: (...args: any[]) => db.replace(...args),
    delete: (...args: any[]) => db.delete(...args),
  };
}
