import { restoreFrameTags, sessionMessageIntentOf, SESSION_MESSAGE_OPEN_TAG, UNCONFIRMED_DELIVERY_REASON, type SessionMessageIntent } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";

const LINEAGE_LIMIT = 20;

// Every id the work behind one conversation has answered to: handoffs and
// plan handoffs, in both directions. A subagent shares its parent's
// parent_conversation_id field but is not a continuation of it.
async function continuationIds(ctx: { db: any }, start: any): Promise<string[]> {
  const seen = new Set<string>([String(start._id)]);
  const queue: any[] = [start];
  const visit = async (id: unknown) => {
    if (!id || seen.has(String(id)) || seen.size >= LINEAGE_LIMIT) return;
    seen.add(String(id));
    const next = await ctx.db.get(id);
    if (next) queue.push(next);
  };
  for (let conv = queue.shift(); conv; conv = queue.shift()) {
    await visit(conv.handed_off_to_conversation_id);
    await visit(conv.handed_off_from_conversation_id);
    if (conv.parent_message_uuid === "plan-handoff") await visit(conv.parent_conversation_id);
    const children = await ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id))
      .collect();
    for (const child of children) if (child.parent_message_uuid === "plan-handoff") await visit(child._id);
    const heirs = await ctx.db
      .query("conversations")
      .withIndex("by_handed_off_from", (q: any) => q.eq("handed_off_from_conversation_id", conv._id))
      .collect();
    for (const heir of heirs) await visit(heir._id);
  }
  return [...seen];
}

// The most sends one `cast send --cancel` reads from one session into another.
// A worker that reports to its lead for weeks has thousands, each with its
// content; a queued send is among the newest.
export const SEND_HISTORY_READ_LIMIT = 200;

// One session's sends into another, newest first, under any id the target has
// had: rows a restarted role seat carried over are found by where they were
// first sent. `limit` bounds each index read, and no read starts once `limit`
// rows are in hand (the target's own id is read first).
export async function sendRowsInto(
  ctx: { db: any },
  from: Id<"conversations">,
  target: any,
  limit: number,
): Promise<any[]> {
  const rows = new Map<string, any>();
  for (const id of await continuationIds(ctx, target)) {
    for (const [index, field] of [["by_from_conversation", "conversation_id"], ["by_from_moved", "moved_from_conversation_id"]]) {
      if (rows.size >= limit) break;
      const query = ctx.db
        .query("pending_messages")
        .withIndex(index, (q: any) => q.eq("from_conversation_id", from).eq(field, id))
        .order("desc");
      for (const row of await query.take(limit)) rows.set(String(row._id), row);
    }
  }
  return [...rows.values()].sort((a, b) => b.created_at - a.created_at);
}

export const sendRef = (row: any): string => String(row._id).slice(-6);

export const sendPreview = (row: any): string =>
  restoreFrameTags(String(row.content ?? "").replace(SESSION_MESSAGE_OPEN_TAG, "").replace(/\n?<\/session-message>\s*$/, ""))
    .replace(/\s+/g, " ").trim().slice(0, 80);

/** A row failed as unconfirmed: it may have reached the agent, so nothing but a person's retry or its late echo moves it. */
export function isUnconfirmedRow(row: { status: string; delivery_disposition_reason?: string }): boolean {
  return row.status === "failed" && row.delivery_disposition_reason === UNCONFIRMED_DELIVERY_REASON;
}

// A send that may have landed reads "unconfirmed", never "failed" or
// "cancelled": its paste was accepted but no echo confirmed it (failed as
// unconfirmed, then cancelled by the 24h expiry), or a fenced delivery was
// abandoned as ambiguous. A sender told "failed" resends, and the recipient
// reads it twice.
export function sendStatusOf(row: any): string {
  if (isUnconfirmedRow(row)) return "unconfirmed";
  if (row.status === "cancelled" && !row.merged_into && (row.paste_verified_at || /ambiguous/.test(row.delivery_status ?? ""))) return "unconfirmed";
  return row.status;
}

export type SendStatusRow = { ref: string; created_at: number; status: string; typed_in_at?: number; delivered_at?: number; reason?: string; intent: SessionMessageIntent; preview: string };

// One line of `cast send --status`.
export const sendStatusRow = (row: any): SendStatusRow => ({
  ref: sendRef(row),
  created_at: row.created_at,
  status: sendStatusOf(row),
  typed_in_at: row.paste_verified_at,
  reason: row.status === "delivered" || isUnconfirmedRow(row) ? undefined : row.delivery_disposition_reason,
  delivered_at: row.status === "delivered" ? row.delivered_at : undefined,
  intent: sessionMessageIntentOf(row.content),
  preview: sendPreview(row),
});

// How long a daemon's claim holds a row it has not yet marked. An attempt that
// gives up hands the row back (rependPendingMessage), which clears the claim.
export const CLAIM_HOLD_MS = 5 * 60_000;

// How a daemon asks for a row. "scan": its delivery scan, checking the row is
// still its own before it decides whether to deliver. A scan that then skips
// the row (a prompt hold, a delivery already active) must leave it unchanged,
// or the subscription hands it straight back. "paste": the re-check right
// before a paste; it also passes a row this device already marked injected,
// and refuses one cancelled while the attempt ran. None: an attempt's
// admission, and every claim of a daemon too old to say.
export type ClaimUse = "scan" | "paste";

export const claimView = <T extends { status: string }>(row: T, use?: ClaimUse): T =>
  use === "paste" && row.status === "injected" ? { ...row, status: "pending" } : row;

// The claim's stamp, which holds off a cancel. Written at most once per half
// hold, so a daemon that claims on every pass writes the row once every few
// minutes, not at the subscription's round-trip speed.
export async function stampClaim(ctx: { db: any }, row: any, use?: ClaimUse): Promise<void> {
  const now = Date.now();
  if (use === "scan" || row.status !== "pending" || now - (row.claimed_at ?? 0) < CLAIM_HOLD_MS / 2) return;
  await ctx.db.patch(row._id, { claimed_at: now }); // the daemon may paste from here
}

function isBeingDelivered(row: any, now: number): boolean {
  return row.status === "injected"
    || !!row.paste_verified_at
    || sendStatusOf(row) === "unconfirmed"
    || ["claimed", "delivery-started", "ambiguous"].includes(row.delivery_status)
    || (row.status === "pending" && now - (row.claimed_at ?? 0) < CLAIM_HOLD_MS);
}

export type SendCancelOutcome = "cancelled" | "being_delivered" | "delivered";

export async function cancelRows(
  rows: any[],
  cancel: (row: any) => Promise<string>,
): Promise<Array<{ ref: string; preview: string; outcome: SendCancelOutcome }>> {
  const now = Date.now();
  const sends: Array<{ ref: string; preview: string; outcome: SendCancelOutcome }> = [];
  for (const row of rows) {
    const outcome = row.status === "delivered"
      ? "delivered"
      : isBeingDelivered(row, now)
        ? "being_delivered"
        : ((await cancel(row)) as SendCancelOutcome);
    sends.push({ ref: sendRef(row), preview: sendPreview(row), outcome });
  }
  return sends;
}
