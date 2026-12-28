// Queueing texts from codecast's line to a person: replies the line owes
// (pairing, STOP, the stranger line, refusals) go at once, and alerts (a
// decision card, a blocked session, a failed deploy) wait like a phone push
// does, then go through channels/textRail.flush.
//
// A leaf: no Convex function is defined here and nothing heavier than the
// generated api is imported, so conversations.ts, deploys.ts and
// lib/decisionPush.ts can stage an alert without growing their import graph.
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { sha256Hex } from "./awsSigV4";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

type Ctx = { db: any; scheduler?: { runAfter: (ms: number, fn: any, args: any) => Promise<unknown> } };

const phoneHash = (handle: string) => sha256Hex(`linq-stop:${handle}`);

// Older links only carry opted_out_at. Preserve those STOPs when the
// person removes or replaces the link, just like a STOP before pairing.
export async function phoneOptOut(ctx: QueryCtx, handle: string) {
  const hash = await phoneHash(handle);
  return ctx.db.query("phone_opt_outs").withIndex("by_hash", (q) => q.eq("handle_hash", hash)).unique();
}

export async function changePhoneConsent(ctx: MutationCtx, handle: string, change: "stop" | "start") {
  const row = await phoneOptOut(ctx, handle);
  if (change === "stop" && !row) await ctx.db.insert("phone_opt_outs", { handle_hash: await phoneHash(handle) });
  if (change === "start" && row) await ctx.db.delete(row._id);
}

export async function deletePhoneLink(ctx: MutationCtx, link: Doc<"phone_links">) {
  if (link.opted_out_at) await changePhoneConsent(ctx, link.handle, "stop");
  await ctx.db.delete(link._id);
}

export type TextAlertKind = "decision" | "blocked" | "deploy_failed";

/** The same debounce a phone push waits when nobody is at the desktop (pushRouter AWAY_DEBOUNCE_MS). */
export const TEXT_ALERT_DEBOUNCE_MS = 20_000;

/** Whether this kind texts the person: decisions and blocked sessions default on, failed deploys off. */
export function textKindOn(link: { text_decisions?: boolean; text_blocked?: boolean; text_deploy_failed?: boolean }, kind: TextAlertKind): boolean {
  if (kind === "decision") return link.text_decisions ?? true;
  if (kind === "blocked") return link.text_blocked ?? true;
  return link.text_deploy_failed ?? false;
}

/** The person's paired phone that may be texted: verified, in a chat they opened, not opted out. */
export async function textablePhoneLink(ctx: { db: any }, userId: Id<"users">): Promise<any | null> {
  const links = await ctx.db.query("phone_links").withIndex("by_user", (q: any) => q.eq("user_id", userId)).collect();
  return links.find((l: any) => l.verified_at && l.linq_chat_id && !l.opted_out_at) ?? null;
}

type OutboundFields = {
  kind: "text" | "decision" | "blocked" | "deploy_failed" | "pairing" | "compliance" | "stranger" | "refusal" | "answer" | "pointer";
  body: string;
  handle?: string;
  user_id?: Id<"users">;
  from_user_id?: Id<"users">;
  phone_link_id?: Id<"phone_links">;
  linq_chat_id?: string;
  conversation_id?: Id<"conversations">;
  decision_id?: Id<"session_decisions">;
  deploy_id?: Id<"deploys">;
  reply_to?: string;
};

/** A text that goes now: recorded, then handed to the adapter. */
export async function sendTextNow(ctx: Ctx, fields: OutboundFields): Promise<Id<"channel_messages">> {
  const now = Date.now();
  const id = await ctx.db.insert("channel_messages", { direction: "outbound", status: "sending", ...fields, created_at: now, updated_at: now });
  await ctx.scheduler?.runAfter(0, internal.channels.linq.deliver, { message_id: id });
  return id;
}

/**
 * An alert for a person, if they paired a phone and turned this kind on. It
 * waits at least the push debounce (and `hold_until`, a session's turn), and
 * the flush holds it further while their desktop is active.
 */
export async function stageTextAlert(
  ctx: Ctx,
  userId: Id<"users">,
  alert: { kind: TextAlertKind; body: string; conversation_id?: Id<"conversations">; decision_id?: Id<"session_decisions">; deploy_id?: Id<"deploys">; hold_until?: number },
): Promise<Id<"channel_messages"> | null> {
  const link = await textablePhoneLink(ctx, userId);
  if (!link || !textKindOn(link, alert.kind)) return null;
  if (alert.decision_id) {
    const prior = await ctx.db.query("channel_messages").withIndex("by_decision", (q: any) => q.eq("decision_id", alert.decision_id)).collect();
    if (prior.some((r: any) => r.direction === "outbound" && String(r.user_id) === String(userId))) return null;
  }
  const now = Date.now();
  const due = Math.max(now + TEXT_ALERT_DEBOUNCE_MS, alert.hold_until ?? 0);
  const id = await ctx.db.insert("channel_messages", {
    direction: "outbound",
    kind: alert.kind,
    status: "queued",
    body: alert.body,
    handle: link.handle,
    user_id: userId,
    phone_link_id: link._id,
    linq_chat_id: link.linq_chat_id,
    ...(alert.conversation_id ? { conversation_id: alert.conversation_id } : {}),
    ...(alert.decision_id ? { decision_id: alert.decision_id } : {}),
    ...(alert.deploy_id ? { deploy_id: alert.deploy_id } : {}),
    due_at: due,
    created_at: now,
    updated_at: now,
  });
  await ctx.scheduler?.runAfter(due - now, internal.channels.textRail.flush, { message_id: id });
  return id;
}
