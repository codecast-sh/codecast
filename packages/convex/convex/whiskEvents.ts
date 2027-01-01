// POST /whisk/events: new mail from Whisk, server to server, turned into the
// `mail` trigger event (lib/whiskEvents.ts has the wire contract and the
// matching rules). It replaces the local 5-minute poll behind `whisk
// subscribe`: a trigger armed with `cast trigger add --on mail --from ...`
// wakes as soon as Whisk's Gmail push lands.
//
// The route checks Whisk's signature with the app secret, finds the codecast
// person whose Whisk connection the event names, drops a message it already
// took (Whisk retries, Gmail replays), and fires the owner's mail triggers.
// Nothing about the mail is stored: the receipt keeps the message id only,
// and is written only when the owner has a mail trigger armed, so mail that
// wakes nothing leaves no row behind.

import { v } from "convex/values";
import { httpAction } from "./_generated/server";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { previousSecret } from "./lib/previousSecret";
import { WHISK_PROVIDER, WHISK_SECRET_ENV } from "./lib/whisk";
import { REDACTED_MAIL_REF, mailEventRef, parseWhiskMailEnvelope, verifyWhiskSignature, type WhiskMailEnvelope } from "./lib/whiskEvents";
import { hasArmedTrigger, scheduleTriggerMatch, type TriggerMatchArgs } from "./lib/triggerMatch";

export const WHISK_EVENTS_PATH = "/whisk/events";

/** Receipts older than this are pruned; Whisk gives up retrying well before. */
export const WHISK_RECEIPT_KEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * The person a Whisk connection belongs to. The connection id is matched
 * when the row recorded one; a row connected before ids were recorded is
 * taken only when it is the only connection to that Whisk user, so an event
 * can never wake the wrong person.
 */
export async function whiskConnectionOwner(
  ctx: { db: any },
  whiskUserId: string,
  connectionId: string,
): Promise<Id<"users"> | null> {
  const rows: Doc<"app_installations">[] = await ctx.db
    .query("app_installations")
    .withIndex("by_provider_account", (q: any) => q.eq("provider", WHISK_PROVIDER).eq("account_id", whiskUserId))
    .collect();
  const exact = rows.find((r) => r.config?.connection_id === connectionId);
  if (exact) return exact.scope_user_id ?? null;
  const legacy = rows.filter((r) => !r.config?.connection_id);
  return rows.length === 1 && legacy.length === 1 ? (legacy[0].scope_user_id ?? null) : null;
}

export type ReceiveResult = { status: "accepted" | "duplicate" | "unknown_connection" };

export const receiveMail = internalMutation({
  args: { envelope: v.any() },
  handler: async (ctx, { envelope: raw }): Promise<ReceiveResult> => {
    const envelope = raw as WhiskMailEnvelope;
    const owner = await whiskConnectionOwner(ctx, envelope.whisk_user_id, envelope.app_session);
    if (!owner) return { status: "unknown_connection" };
    const match: TriggerMatchArgs = {
      event_type: "mail",
      owner_id: owner,
      mail: {
        from_email: envelope.from.email,
        ...(envelope.from.name ? { from_name: envelope.from.name } : {}),
        thread_id: envelope.thread_id,
        ...(envelope.lane ? { lane: envelope.lane } : {}),
      },
      event_ref: mailEventRef(envelope),
      redacted_event_ref: REDACTED_MAIL_REF,
    };
    if (!(await hasArmedTrigger(ctx, match))) return { status: "accepted" };
    const seen = await ctx.db
      .query("whisk_mail_receipts")
      .withIndex("by_user_message", (q) => q.eq("user_id", owner).eq("message_id", envelope.message_id))
      .first();
    if (seen) return { status: "duplicate" };
    await ctx.db.insert("whisk_mail_receipts", { user_id: owner, message_id: envelope.message_id, received_at: Date.now() });
    await scheduleTriggerMatch(ctx, match);
    return { status: "accepted" };
  },
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/**
 * The route. Answers 401 for a bad or stale signature, 400 for a body that
 * is no envelope, 410 for a connection codecast does not hold (Whisk stops
 * retrying both), 503 when this deployment has no Whisk secret (Whisk
 * retries), and 200 otherwise, a duplicate included.
 */
export const whiskEventsHttp = httpAction(async (ctx, request) => {
  const secret = process.env[WHISK_SECRET_ENV];
  if (!secret) return json(503, { error: "whisk_not_configured" });
  const body = await request.text();
  const ok = await verifyWhiskSignature(
    secret,
    request.headers.get("X-Whisk-Timestamp"),
    request.headers.get("X-Whisk-Signature"),
    body,
    Date.now(),
    previousSecret(WHISK_SECRET_ENV),
  );
  if (!ok) return json(401, { error: "bad_signature" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(400, { error: "bad_body" });
  }
  const envelope = parseWhiskMailEnvelope(parsed);
  if (!envelope) return json(400, { error: "bad_envelope" });
  const result: ReceiveResult = await ctx.runMutation(internal.whiskEvents.receiveMail, { envelope });
  if (result.status === "unknown_connection") return json(410, { error: "unknown_connection" });
  return json(200, result);
});

const PRUNE_PAGE = 500;

/** Receipts past their keep, cleared by the cron. */
export const pruneReceipts = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ pruned: number }> => {
    const stale = await ctx.db
      .query("whisk_mail_receipts")
      .withIndex("by_received", (q) => q.lt("received_at", Date.now() - WHISK_RECEIPT_KEEP_MS))
      .take(PRUNE_PAGE);
    for (const row of stale) await ctx.db.delete(row._id);
    // A full page means more are past their keep: keep going until none are.
    if (stale.length === PRUNE_PAGE) await ctx.scheduler.runAfter(0, internal.whiskEvents.pruneReceipts, {});
    return { pruned: stale.length };
  },
});
