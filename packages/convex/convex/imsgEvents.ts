// POST /cli/imsg/event: a new incoming text on the person's own Mac, turned
// into the `imessage` trigger event (docs/proposals/personal-integrations.md
// section 3, "Events without a mirror").
//
// The daemon watches the Messages archive through the local service and posts
// an envelope per new incoming message: the chat (its local id and its guid),
// the sender's handle, the time and the message guid. Never the body,
// attachment names or contact names: a woken session reads the text live with
// `cast imsg read`, from a session private to the person.
//
// The route authenticates the caller's token (the message is that person's),
// drops a message it already took (two Macs on one Apple ID both see it),
// drops a text sent by one of codecast's own Linq numbers (codecast's chat with
// the person must never wake their triggers back), and fires the owner's
// `imessage` triggers. Only the guid is stored, in the receipt.

import { v } from "convex/values";
import type { HttpRouter } from "convex/server";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { registerCliRoute } from "./lib/cliRoute";
import { hasArmedTrigger, scheduleTriggerMatch, type TriggerMatchArgs } from "./lib/triggerMatch";
import { canonicalImessageHandle } from "@codecast/shared/contracts";

export const IMSG_EVENT_PATH = "/cli/imsg/event";

/** Receipts older than this are pruned; a Mac that was offline longer replays nothing older (its watermark moved on). */
const PRUNE_PAGE = 500;

export const IMSG_RECEIPT_KEEP_MS = 7 * 24 * 60 * 60_000;

/** What the daemon posts for one incoming text. No body, ever. */
export type ImsgEnvelope = {
  message_guid: string;
  /** The chat's row id on the posting Mac; differs between Macs. */
  chat_id: number;
  /** The chat's guid, the same on every Mac: what a `chat:` filter names. */
  chat_guid: string;
  is_group: boolean;
  /** The sender's handle, canonical (E.164 or a lowercase email). */
  from: string;
  /** When the text was sent, epoch ms. */
  at: number;
};

// Guids, chat guids and handles go into a command line in the event's read
// hint, so anything outside this set is refused rather than quoted.
const SAFE = /^[A-Za-z0-9;:+@._\-]{1,200}$/;
// A chat guid also carries the tag of a filtered sender, `SMS;-;+15551230001(smsft)`.
const CHAT_GUID = /^[A-Za-z0-9;:+@._\-()]{1,200}$/;
// A sender is a canonical handle, E.164, a short code or an email: never a ';'.
const SHORT_CODE = /^\d{3,8}$/;
const HANDLE = /^(\+\d{8,15}|\d{3,8}|[A-Za-z0-9+._\-]+@[A-Za-z0-9.\-]+)$/;

/** The envelope, or null when the body is not one. Unknown fields (a body a
 *  newer or broken daemon sent) are dropped, never stored or forwarded. */
export function parseImsgEnvelope(raw: unknown): ImsgEnvelope | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const s = (x: unknown, safe = SAFE) => (typeof x === "string" && safe.test(x) ? x : null);
  const message_guid = s(b.message_guid);
  const chat_guid = s(b.chat_guid, CHAT_GUID);
  const fromRaw = typeof b.from === "string" ? b.from : null;
  const handle = fromRaw ? canonicalImessageHandle(fromRaw) : null;
  const from = handle && HANDLE.test(handle) ? handle : null;
  if (!message_guid || !chat_guid || !from) return null;
  if (typeof b.chat_id !== "number" || !Number.isInteger(b.chat_id) || b.chat_id < 0) return null;
  if (typeof b.at !== "number" || !Number.isFinite(b.at)) return null;
  return { message_guid, chat_id: b.chat_id, chat_guid, is_group: b.is_group === true, from, at: b.at };
}

/** The command a woken run reads the text with: the person for a direct chat, the chat for a group, a filtered sender (its chat is
 *  apart from the person's own) or a short code (bare digits read as a chat id). */
export function imsgReadCommand(envelope: Pick<ImsgEnvelope, "is_group" | "from" | "chat_guid">): string {
  const byChat = envelope.is_group || envelope.chat_guid.endsWith(")") || SHORT_CODE.test(envelope.from);
  return `cast imsg read '${byChat ? envelope.chat_guid : envelope.from}'`;
}

/** What a run whose session is private to the owner is told: who, which chat, when. Never the text. */
export function imsgEventRef(envelope: ImsgEnvelope): { title: string; read: string } {
  const where = envelope.is_group ? `in group chat ${envelope.chat_guid}` : `(chat ${envelope.chat_guid})`;
  return {
    title: `Text from ${envelope.from} ${where} at ${new Date(envelope.at).toISOString()}`,
    read: imsgReadCommand(envelope),
  };
}

/** What any other run is told (decision sd-5121): that a text matched, and nothing about it. */
export const REDACTED_IMSG_REF = {
  title: "A new text matched your trigger. This session is not private to you, so who sent it stays out of it: read it from a session only you can see.",
};

export type ImsgReceiveResult = { status: "accepted" | "duplicate" | "own_line" } | { error: string; code: string };

/** Whether `handle` is one of codecast's own Linq numbers. */
async function isCodecastLine(ctx: { db: any }, handle: string): Promise<boolean> {
  const lines: Array<{ phone_number: string }> = await ctx.db.query("linq_lines").collect();
  return lines.some((l) => canonicalImessageHandle(l.phone_number) === handle);
}

export const receiveText = internalMutation({
  args: { api_token: v.string(), envelope: v.any() },
  handler: async (ctx, { api_token, envelope: raw }): Promise<ImsgReceiveResult> => {
    const owner: Id<"users"> | undefined = (await verifyApiToken(ctx, api_token))?.userId;
    if (!owner) return { error: "Invalid or expired token", code: "UNAUTHORIZED" };
    const envelope = parseImsgEnvelope(raw);
    if (!envelope) return { error: "Not an iMessage envelope", code: "INVALID" };
    if (await isCodecastLine(ctx, envelope.from)) return { status: "own_line" };
    const match: TriggerMatchArgs = {
      event_type: "imessage",
      owner_id: owner,
      imessage: { from_handle: envelope.from, chat_guid: envelope.chat_guid },
      event_ref: imsgEventRef(envelope),
      redacted_event_ref: REDACTED_IMSG_REF,
    };
    // No trigger armed: nothing to fire and nothing to dedupe, so no receipt.
    if (!(await hasArmedTrigger(ctx, match))) return { status: "accepted" };
    const seen = await ctx.db
      .query("imsg_event_receipts")
      .withIndex("by_user_guid", (q) => q.eq("user_id", owner).eq("message_guid", envelope.message_guid))
      .first();
    if (seen) return { status: "duplicate" };
    await ctx.db.insert("imsg_event_receipts", { user_id: owner, message_guid: envelope.message_guid, received_at: Date.now() });

    await scheduleTriggerMatch(ctx, match);
    return { status: "accepted" };
  },
});

export async function imsgEvent(ctx: { runMutation: (ref: any, args: any) => Promise<any> }, body: any): Promise<ImsgReceiveResult> {
  if (typeof body?.api_token !== "string") return { error: "Not signed in", code: "UNAUTHORIZED" };
  return await ctx.runMutation((internal as any).imsgEvents.receiveText, { api_token: body.api_token, envelope: body.envelope });
}

/** /cli/imsg/event on the CLI router (http.ts). */
export function registerImsgEventRoutes(http: HttpRouter): void {
  registerCliRoute(http, IMSG_EVENT_PATH, imsgEvent);
}

/** Receipts past their keep, cleared by the cron. */
export const pruneReceipts = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ pruned: number }> => {
    const stale = await ctx.db
      .query("imsg_event_receipts")
      .withIndex("by_received", (q) => q.lt("received_at", Date.now() - IMSG_RECEIPT_KEEP_MS))
      .take(PRUNE_PAGE);
    for (const row of stale) await ctx.db.delete(row._id);
    // A full page means more are past their keep: keep going until none are.
    if (stale.length === PRUNE_PAGE) await ctx.scheduler.runAfter(0, (internal as any).imsgEvents.pruneReceipts, {});
    return { pruned: stale.length };
  },
});
