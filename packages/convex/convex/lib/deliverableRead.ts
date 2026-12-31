// Which pending messages a device may deliver, and the bounded read that finds them.
import { isHostedAgentType } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { isConversationSafetyBlocked, type ConversationSafetyState } from "../conversationSafety";
import { isFencedPendingMessage, legacyConversationAcceptsDaemonWork } from "../executionBindings";
import { UNOWNED_TARGET_DEVICE } from "../pendingMessageWrites";
import { profileStamps, sameProfileStamps } from "./pendingProfileStamps";
import { headOfEachQueue, queueOrder } from "./sessionQueue";

// The owner of a pending message is whoever owns the target conversation — that's the daemon
// responsible for delivering it. For a self-send owner == sender; for a team send they differ.
// owner_user_id is denormalized onto the row (backfilled on legacy rows); fall back to the
// conversation's user_id so an un-backfilled row still routes correctly.
export function pendingMessageOwnerId(
  message: { owner_user_id?: Id<"users"> },
  conversation: { user_id: Id<"users"> }
): string {
  return (message.owner_user_id ?? conversation.user_id).toString();
}

type DeliverableMessage = {
  from_user_id: Id<"users">;
  owner_user_id?: Id<"users">;
  status: string;
  delivery_protocol_version?: number;
};

type DeliverableConversation = ConversationSafetyState & {
  user_id: Id<"users">;
  owner_device_id?: string;
  execution_protocol_state?: string;
  register_only?: boolean;
  ended_at?: number;
  start_queue_key?: number;
  move_wait?: unknown;
};

export function canDaemonSeePendingMessage(
  message: DeliverableMessage,
  conversation: DeliverableConversation,
  userId: Id<"users">,
  deviceId: string,
): boolean {
  return !conversation.register_only && canDeliverPendingMessage(message, conversation, userId, deviceId);
}

export function canRelaySeePendingMessage(
  message: DeliverableMessage,
  conversation: DeliverableConversation,
  userId: Id<"users">,
  deviceId: string,
): boolean {
  return !!conversation.register_only
    && !conversation.ended_at
    && conversation.owner_device_id === deviceId
    && canDeliverPendingMessage(message, conversation, userId, deviceId);
}

function canDeliverPendingMessage(
  message: DeliverableMessage,
  conversation: DeliverableConversation,
  userId: Id<"users">,
  deviceId: string,
): boolean {
  if (isConversationSafetyBlocked(conversation)) return false;
  // Absence is the only legacy marker. Quiescing and fenced conversations are
  // never permissive fallbacks, and a stamped row can never leak back into the
  // legacy poll even if a conversation projection is stale.
  if (isFencedPendingMessage(message) || !legacyConversationAcceptsDaemonWork(conversation)) {
    return false;
  }
  // A row the web parked on the cloud host is nobody's to deliver until a local
  // daemon has prepared the host and placed it (cloud.placeConversation). The
  // message waits as pending and rides the real start.
  if ((conversation as any).cloud_placement === "pending") return false;
  // A bulk migration is moving the row between machines (sessionMigrations):
  // the source is being quiesced and its transcript transferred, and the
  // destination does not own it yet. Nobody delivers; the message waits as
  // pending and rides the resume on the destination once the fence clears.
  if ((conversation as any).migration) return false;
  // A moved session whose old machine has not ended its agent yet: a delivery would start a second one beside it.
  if (conversation.move_wait) return false;
  // A session waiting in the work queue (workQueue.ts) has not started, and a
  // delivery would bring it up past the queue. Its messages wait as pending
  // and deliver once the drain starts it.
  if (conversation.start_queue_key !== undefined) return false;
  // A hosted conversation (agent_type "codecast") is run by this backend's
  // turn engine, which consumes its pending rows itself (assistant/entry.ts).
  // No daemon delivers into it, resumes it or launches it.
  if (isHostedAgentType((conversation as any).agent_type)) return false;
  // Delivery is the TARGET owner's job, not the sender's — a teammate's message is delivered by
  // the owner's daemon. (For a self-send these are the same user.)
  if (pendingMessageOwnerId(message, conversation) !== userId.toString()) return false;
  if (message.status !== "pending") return false;
  // DPM-02: the owning device is the ONLY device that delivers, however long it
  // has been offline. Delivery to another machine happens when a person moves
  // the conversation (reassignToDevice / moveToRemote restamp owner_device_id,
  // so the target owns the row before it acts), never by a daemon adopting it:
  // an adopter without the checkout runs the session in its $HOME. An unowned
  // conversation is first-claim among the owner user's local daemons.
  return !conversation.owner_device_id || conversation.owner_device_id === deviceId;
}

const EXTRA_SESSION_LIMIT = 50;
const DEVICE_READ_LIMIT = 200;

// When the device read came back full, the oldest pending row of each of up to 50 sessions it did not reach, walking
// the conversation index around the sessions it did, so one busy session does not hide the rest. The walk starts past
// `after` (the last session the previous read reached) and wraps to the bottom: held sessions keep their rows pending,
// so a walk that always started at the bottom gave the same 50 of them every slot on every read.
async function oldestRowOfOtherSessions(ctx: any, ownerUserId: Id<"users">, deviceId: string, deviceRows: any[], after?: Id<"conversations">): Promise<any[]> {
  const skip = Array.from(new Set<Id<"conversations">>(deviceRows.map((row: any) => row.conversation_id))).sort();
  const extra: any[] = [];
  const passes: [Id<"conversations"> | undefined, Id<"conversations"> | undefined][] = after === undefined ? [[undefined, undefined]] : [[after, undefined], [undefined, after]];
  for (const [from, to] of passes) {
    let lower = from;
    // The wrapped pass ends at `after` itself, unless the device read already holds that session.
    const last = to !== undefined && !skip.includes(to) ? { id: to, inclusive: true } : { id: to, inclusive: false };
    for (const upper of [...skip.filter((id) => (from === undefined || id > from) && (to === undefined || id < to)).map((id) => ({ id, inclusive: false })), last]) {
      while (extra.length < EXTRA_SESSION_LIMIT) {
        const row = await ctx.db.query("pending_messages").withIndex("by_owner_status_device_conversation", (q: any) => {
          let range = q.eq("owner_user_id", ownerUserId).eq("status", "pending").eq("target_device_id", deviceId);
          if (lower !== undefined) range = range.gt("conversation_id", lower);
          if (upper.id !== undefined) range = upper.inclusive ? range.lte("conversation_id", upper.id) : range.lt("conversation_id", upper.id);
          return range;
        }).first();
        if (!row) break;
        extra.push(row);
        lower = row.conversation_id;
      }
      if (extra.length === EXTRA_SESSION_LIMIT) return extra;
      lower = upper.id;
    }
  }
  return extra;
}

// Convex fails a query that reads 16 MiB, and a failed read here leaves a device with no messages at all. The last row
// read may pass this limit by its own size, at most the 1 MiB a document holds. Each document counts as its JSON in
// UTF-8, which is no smaller than what Convex charges for it.
const DELIVERABLE_READ_BYTES = 14.75 * 1024 * 1024;
export const readBytes = (doc: unknown): number => doc ? new TextEncoder().encode(JSON.stringify(doc)).length : 0;

// The set of pending messages THIS daemon should deliver: every still-pending row whose target
// conversation this user owns and this device may serve.
//
// We union two index scans rather than trusting owner_user_id to be set on every row:
//   - by_owner_status (owner_user_id) — finds teammate sends, where owner != sender.
//   - by_user_status (from_user_id)   — finds the user's OWN sends even if owner_user_id was never
//                                        stamped (a self-send's owner is always its sender).
// An index eq() can't match an unset optional field, so a self-send written by a path that forgot
// owner_user_id would be invisible to the owner scan alone — silently undeliverable. The legacy
// from_user_id scan is the safety net that makes delivery independent of that denormalization.
// canDaemonSeePendingMessage (which falls back owner_user_id ?? conversation.user_id) is the final
// gate on every candidate, so the union never delivers anything the owner shouldn't see.
export async function collectDeliverableForOwner(
  ctx: { db: any },
  ownerUserId: Id<"users">,
  deviceId: string,
  spreadAfter?: Id<"conversations">,
): Promise<any[]> {
  return (await readDeliverable(ctx, ownerUserId, deviceId, canDaemonSeePendingMessage, spreadAfter)).map(({ row }) => row);
}

// The same read for a relay device, which also needs where each session takes its messages.
export async function collectDeliverableForRelay(
  ctx: { db: any },
  ownerUserId: Id<"users">,
  deviceId: string,
  spreadAfter?: Id<"conversations">,
): Promise<any[]> {
  return (await readDeliverable(ctx, ownerUserId, deviceId, canRelaySeePendingMessage, spreadAfter))
    .map(({ row, conversation }) => ({ ...row, delivery_target: conversation.delivery_target, session_id: conversation.session_id }));
}

// Each row comes with its conversation, so a caller never loads one again: DELIVERABLE_READ_BYTES counts only the
// documents read here.
async function readDeliverable(
  ctx: { db: any },
  ownerUserId: Id<"users">,
  deviceId: string,
  canSee: (message: any, conversation: any, userId: Id<"users">, deviceId: string) => boolean,
  spreadAfter?: Id<"conversations">,
): Promise<Array<{ row: any; conversation: any }>> {
  // Bounded scans, oldest first. Unbounded collects made this query's cost track
  // the pending BACKLOG, so the exact moment delivery fell behind (backend
  // brownout) was the moment the query grew heavy enough to time out — killing
  // the subscription that would have drained the backlog. Delivering the oldest
  // slice re-fires the reactive query as rows leave "pending", so a deep backlog
  // drains in waves instead of wedging.
  //
  // This device's and unowned conversations' rows are read first, by the device each is stamped for (target_device_id):
  // read as the account's 500 oldest, one device's stuck backlog hid every other device's messages (Dec 1). Small
  // account-wide reads still find rows from before the stamp, or moved before it followed the session (lib/queueWait.ts). At most 400 rows.
  // A full device read adds the oldest row of up to 50 more sessions past spreadAfter and the 12 newest rows people
  // sent (at most 462 rows); each row carries spread_next, where that walk stopped, to pass back as spread_after.
  // The lookups for each session's front row at the end stop once the whole read reaches DELIVERABLE_READ_BYTES.
  const scan = (index: string, field: string, take: number, device?: string) => ctx.db
    .query("pending_messages")
    .withIndex(index, (q: any) => {
      const range = q.eq(field, ownerUserId).eq("status", "pending");
      return device === undefined ? range : range.eq("target_device_id", device);
    })
    .take(take);
  const reads = await Promise.all([
    scan("by_owner_status_device", "owner_user_id", DEVICE_READ_LIMIT, deviceId), scan("by_owner_status_device", "owner_user_id", 100, UNOWNED_TARGET_DEVICE),
    scan("by_owner_status", "owner_user_id", 50), scan("by_user_status", "from_user_id", 50),
  ]);
  // The rotation sees just the first insertion in each session. A person can
  // move a later send ahead of it. Include both in headOfEachQueue so the
  // chosen order survives a backlog, even before the next rotation.
  const [spread, recentHuman] = reads[0].length === DEVICE_READ_LIMIT ? await Promise.all([
    oldestRowOfOtherSessions(ctx, ownerUserId, deviceId, reads[0], spreadAfter),
    ctx.db.query("pending_messages").withIndex("by_owner_status_device_human", (q: any) =>
      q.eq("owner_user_id", ownerUserId).eq("status", "pending").eq("target_device_id", deviceId).eq("human", true)
    ).order("desc").take(12),
  ]) : [[], []];

  // DPM-02: this query reads pending rows and their conversations only. Owner
  // mismatch is decided from the conversation row alone (canDaemonSeePendingMessage),
  // so the subscription takes no dependency on the devices table and never
  // refires on fleet heartbeats.
  const owned = [];
  const seen = new Set<string>();
  const conversations = new Map<string, Promise<any>>();
  for (const message of [...reads.flat(), ...recentHuman, ...spread]) {
    const key = message._id.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const id = String(message.conversation_id);
    if (!conversations.has(id)) conversations.set(id, ctx.db.get(message.conversation_id));
    const conversation = await conversations.get(id);
    if (!conversation) continue;
    if (canSee(message, conversation, ownerUserId, deviceId)) {
      // Stamped here (the row is already loaded) so delivery can refuse a leftover Codex thread after an in-place switch, and runs under its Codex or OpenCode profile.
      owned.push({ ...message, conversation_agent_type: conversation.agent_type ?? null, ...profileStamps(conversation, ownerUserId) });
    }
  }
  // Every scan above is capped by insertion order, so a session's front row can lie outside all of them: moved to the
  // front (queue_at), queued before the device stamp, or stamped for a device the session left before the stamp followed it. Each session asks for
  // a row ahead of the first moved and the first unmoved row it already has, so one that has its front reads nothing.
  let bytes = 0;
  for (const doc of [...reads.flat(), ...recentHuman, ...spread, ...await Promise.all(conversations.values())]) bytes += readBytes(doc);
  const sessions = new Map<string, { any: any; moved?: any; unmoved?: any }>();
  for (const m of owned) {
    const id = String(m.conversation_id);
    if (!sessions.has(id)) sessions.set(id, { any: m });
    const first = sessions.get(id)!;
    const kind = m.queue_at === undefined ? "unmoved" : "moved";
    if (!first[kind] || queueOrder(m) < queueOrder(first[kind])) first[kind] = m;
  }
  for (const [id, { any, moved, unmoved }] of sessions) {
    const conversation = await conversations.get(id);
    for (const kind of ["moved", "unmoved"] as const) {
      if (bytes >= DELIVERABLE_READ_BYTES) break;
      const row = await ctx.db.query("pending_messages").withIndex("by_conversation_status_queue", (q: any) => {
        const pending = q.eq("conversation_id", any.conversation_id).eq("status", "pending");
        if (kind === "moved") {
          const ahead = pending.gt("queue_at", undefined);
          return moved ? ahead.lt("queue_at", moved.queue_at) : ahead;
        }
        const ahead = pending.eq("queue_at", undefined);
        return unmoved ? ahead.lt("created_at", unmoved.created_at) : ahead;
      }).first();
      if (!row) continue;
      bytes += readBytes(row);
      if (seen.has(String(row._id)) || !canSee(row, conversation, ownerUserId, deviceId)) continue;
      owned.push({ ...row, conversation_agent_type: any.conversation_agent_type, ...sameProfileStamps(any) });
    }
  }
  return await Promise.all(headOfEachQueue(owned).map(async (row) => ({
    row: spread.length ? { ...row, spread_next: spread.at(-1).conversation_id } : row,
    conversation: await conversations.get(String(row.conversation_id)),
  })));
}
