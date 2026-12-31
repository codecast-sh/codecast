// The outbound half of codecast's Linq line: send into a chat, typing,
// tapbacks, the contact card, and the list calls the reconciler pages.
//
// Codecast shares Union's Linq account (sd-5120), so a send must never let
// Linq pick the line. A new chat is created with `from` set to codecast's
// line (linq_lines); a send into an existing chat goes only into a chat whose
// line was checked to be codecast's when it was recorded (the inbound handler
// stores a chat id only from a text that reached our line). The auto-routing
// `/v3/messages` endpoint is never called.
//
// Codecast never texts a number first: an outbound row with no chat id fails
// rather than opening one. openChat exists for the link rule (a chat's first
// message may carry no link, Linq error 1005) and is pinned to our line.
import { v } from "convex/values";
import { phoneOptOut } from "../accountDelete";
import { internalAction, internalMutation, internalQuery } from "../functions";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  clipForLinq,
  isFirstMessageLinkError,
  linePace,
  splitForNewChat,
} from "../lib/linqProtocol";

export const LINQ_BASE_URL = "https://api.linqapp.com/api/partner";

export class LinqError extends Error {
  constructor(readonly status: number, readonly body: string, path: string) {
    super(`linq ${status} on ${path}`);
    this.name = "LinqError";
  }
}

/** One Linq call. The key comes from Convex env and is never logged. */
export async function linqApi<T>(path: string, init: { method: string; body?: unknown } = { method: "GET" }): Promise<T> {
  const key = process.env.LINQ_API_KEY;
  if (!key) throw new Error("LINQ_API_KEY not set");
  const res = await fetch(`${LINQ_BASE_URL}${path}`, {
    method: init.method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new LinqError(res.status, text.slice(0, 500), path.split("?")[0]);
  }
  if (!res.headers.get("content-type")?.includes("application/json")) return undefined as T;
  return (await res.json()) as T;
}

const textParts = (body: string) => [{ type: "text", value: clipForLinq(body) }];

export type LinqSent = { chatId: string; messageId: string; service?: string };

/** A message into a chat that is already on codecast's line. */
export async function sendToChat(chatId: string, body: string, replyTo?: string): Promise<LinqSent> {
  const r = await linqApi<{ chat_id?: string; message: { id: string | number; service?: string } }>(`/v3/chats/${encodeURIComponent(chatId)}/messages`, {
    method: "POST",
    body: { message: { parts: textParts(body), ...(replyTo ? { reply_to: { message_id: replyTo } } : {}) } },
  });
  return { chatId, messageId: String(r.message.id), service: r.message.service };
}

/** A new chat from codecast's line. `from` is required and always ours. */
export async function createChat(from: string, to: string, body: string): Promise<LinqSent> {
  if (!from) throw new Error("no codecast line to send from");
  const r = await linqApi<{ chat: { id: string | number; message: { id: string | number } } }>("/v3/chats", {
    method: "POST",
    body: { from, to: [to], message: { parts: textParts(body) } },
  });
  return { chatId: String(r.chat.id), messageId: String(r.chat.message.id) };
}

/**
 * The first send of a chat, split around the link rule: a body with a link
 * goes as a linkless opener and then the rest; a body Linq refuses anyway
 * (its detector saw a link the pattern missed) goes again behind the fixed
 * opener. The id returned is the body's, not the opener's.
 */
export async function openChat(from: string, to: string, body: string): Promise<LinqSent> {
  const split = splitForNewChat(body);
  if (!split) {
    try {
      return await createChat(from, to, body);
    } catch (err) {
      if (!(err instanceof LinqError) || !isFirstMessageLinkError(err.status, err.body)) throw err;
      return sendSplit(from, to, splitForNewChat(body, { force: true })!);
    }
  }
  return sendSplit(from, to, split);
}

async function sendSplit(from: string, to: string, split: { opener: string; rest: string }): Promise<LinqSent> {
  const opened = await createChat(from, to, split.opener);
  return sendToChat(opened.chatId, split.rest);
}

/**
 * A send into a chat that Linq refuses as its first message with a link
 * (1005) goes again as opener then body, the same split a new chat uses.
 */
export async function sendIntoChat(chatId: string, body: string, replyTo?: string): Promise<LinqSent> {
  try {
    return await sendToChat(chatId, body, replyTo);
  } catch (err) {
    if (!(err instanceof LinqError) || !isFirstMessageLinkError(err.status, err.body)) throw err;
    const split = splitForNewChat(body) ?? splitForNewChat(body, { force: true })!;
    await sendToChat(chatId, split.opener);
    return sendToChat(chatId, split.rest, replyTo);
  }
}

export async function setTyping(chatId: string, on: boolean): Promise<void> {
  await linqApi(`/v3/chats/${encodeURIComponent(chatId)}/typing`, { method: on ? "POST" : "DELETE" });
}

/** A tapback by name (love, like, dislike, laugh, emphasize, question). */
export async function react(messageId: string, type: string): Promise<void> {
  await linqApi(`/v3/messages/${encodeURIComponent(messageId)}/reactions`, { method: "POST", body: { operation: "add", type } });
}

export async function shareContactCard(chatId: string): Promise<void> {
  await linqApi(`/v3/chats/${encodeURIComponent(chatId)}/share_contact_card`, { method: "POST" });
}

export type LinqChatRow = { id: string; updated_at: string; is_group?: boolean };
export type LinqMessageRow = {
  id: string;
  is_from_me: boolean;
  is_delivered?: boolean;
  is_read?: boolean;
  parts?: Array<{ type: string; value: string }>;
  from_handle?: { handle: string };
  reply_to?: { message_id: string } | null;
};

export async function listChats(params: { from: string; cursor?: string; limit?: number }): Promise<{ chats: LinqChatRow[]; next_cursor?: string }> {
  const q = new URLSearchParams({ from: params.from, limit: String(params.limit ?? 100) });
  if (params.cursor) q.set("cursor", params.cursor);
  return linqApi(`/v3/chats?${q}`);
}

export async function listMessages(chatId: string, params: { cursor?: string; limit?: number } = {}): Promise<{ messages: LinqMessageRow[]; next_cursor?: string }> {
  const q = new URLSearchParams({ limit: String(params.limit ?? 100) });
  if (params.cursor) q.set("cursor", params.cursor);
  return linqApi(`/v3/chats/${encodeURIComponent(chatId)}/messages?${q}`);
}

// ── Delivery of one outbound row ────────────────────────────────────────────

type DeliveryPlan =
  | { go: false; reason: string }
  | {
      go: true;
      body: string;
      chatId: string;
      replyTo?: string;
      lineId: Id<"linq_lines">;
      line: { reputation_state: string; last_sent_at?: number; sent_day?: string; sent_today?: number };
      linkId?: Id<"phone_links">;
    };

/** What one outbound row needs to go: its chat, our line, and whether its person still takes texts. */
export const planDelivery = internalQuery({
  args: { message_id: v.id("channel_messages") },
  handler: async (ctx, args): Promise<DeliveryPlan> => {
    const row = await ctx.db.get(args.message_id);
    if (!row || row.direction !== "outbound") return { go: false, reason: "no such outbound row" };
    if (row.status !== "sending" && row.status !== "held") return { go: false, reason: `already ${row.status}` };
    const line = await ctx.db.query("linq_lines").withIndex("by_active", (q) => q.eq("active", true)).first();
    if (!line) return { go: false, reason: "no active codecast line" };
    const link = row.phone_link_id ? await ctx.db.get(row.phone_link_id) : null;
    // A queued send must never reach a phone the person has since replaced.
    if (row.phone_link_id && !link?.verified_at && row.kind !== "compliance") return { go: false, reason: "unpaired" };
    // Only explicit compliance replies can go out after STOP.
    const handle = link?.handle ?? row.handle;
    if (row.kind !== "compliance" && (link?.opted_out_at || (handle && await phoneOptOut(ctx, handle)))) {
      return { go: false, reason: "opted out" };
    }
    const chatId = row.linq_chat_id ?? link?.linq_chat_id;
    if (!chatId) return { go: false, reason: "no chat: codecast never texts a number first" };
    return {
      go: true,
      body: row.body,
      chatId,
      replyTo: row.reply_to,
      lineId: line._id,
      line: { reputation_state: line.reputation_state, last_sent_at: line.last_sent_at, sent_day: line.sent_day, sent_today: line.sent_today },
      linkId: row.kind === "compliance" ? undefined : link?._id,
    };
  },
});

export const markOutbound = internalMutation({
  args: {
    message_id: v.id("channel_messages"),
    status: v.union(v.literal("sent"), v.literal("failed"), v.literal("held"), v.literal("skipped")),
    linq_message_id: v.optional(v.string()),
    linq_chat_id: v.optional(v.string()),
    error: v.optional(v.string()),
    line_id: v.optional(v.id("linq_lines")),
  },
  handler: async (ctx, args): Promise<void> => {
    // Only a send in flight takes a result: a row a webhook already marked
    // delivered or read, or a card answered meanwhile, keeps its status.
    const row = await ctx.db.get(args.message_id);
    if (!row || row.status !== "sending") return;
    const now = Date.now();
    await ctx.db.patch(args.message_id, {
      status: args.status,
      updated_at: now,
      ...(args.linq_message_id ? { linq_message_id: args.linq_message_id } : {}),
      ...(args.linq_chat_id ? { linq_chat_id: args.linq_chat_id } : {}),
      ...(args.error ? { error: args.error } : {}),
    });
    // A blocked ask that never reached the person is not a texted one (textRail.performTextFlush).
    if (row.kind === "blocked" && row.conversation_id && (args.status === "failed" || args.status === "skipped")) {
      await ctx.db.patch(row.conversation_id, { texted_ask: undefined });
    }
    if (args.status === "sent" && args.line_id) {
      const line = await ctx.db.get(args.line_id);
      if (line) {
        const today = new Date(now).toISOString().slice(0, 10);
        await ctx.db.patch(line._id, {
          last_sent_at: now,
          sent_day: today,
          sent_today: line.sent_day === today ? (line.sent_today ?? 0) + 1 : 1,
          updated_at: now,
        });
      }
    }
  },
});

// Two deliveries can finish together. Reserve the share separately from the
// receipt so a rejected request never counts as a successful day. An interrupted
// action releases its reservation after a minute.
const cardArgs = { link_id: v.id("phone_links"), chat_id: v.string(), day: v.string() };
export const claimCardShare = internalMutation({
  args: cardArgs,
  handler: async (ctx, args): Promise<number | null> => {
    const link = await ctx.db.get(args.link_id);
    if (!link?.verified_at || link.opted_out_at || link.linq_chat_id !== args.chat_id) return null;
    const now = Date.now();
    if (!link.contact_card_chat_id || link.contact_card_chat_id === args.chat_id) {
      if (link.contact_card_shared_on === args.day || (link.contact_card_started_at ?? 0) > now - 60_000) return null;
    }
    await ctx.db.patch(link._id, {
      contact_card_chat_id: args.chat_id, contact_card_started_at: now, contact_card_shared_on: undefined,
    });
    return now;
  },
});

export const finishCardShare = internalMutation({
  args: { ...cardArgs, started_at: v.number(), shared: v.boolean() },
  handler: async (ctx, args): Promise<void> => {
    const link = await ctx.db.get(args.link_id);
    if (link?.contact_card_started_at !== args.started_at || link.contact_card_chat_id !== args.chat_id) return;
    await ctx.db.patch(link._id, {
      contact_card_started_at: undefined, contact_card_shared_on: args.shared ? args.day : undefined, updated_at: Date.now(),
    });
  },
});

/** Sends one outbound row, within the line's pace. */
export const deliver = internalAction({
  args: { message_id: v.id("channel_messages") },
  handler: async (ctx, args): Promise<void> => {
    const plan: DeliveryPlan = await ctx.runQuery(internal.channels.linq.planDelivery, args);
    if (!plan.go) {
      await ctx.runMutation(internal.channels.linq.markOutbound, { message_id: args.message_id, status: "skipped", error: plan.reason });
      return;
    }
    const now = Date.now();
    const pace = linePace(plan.line, now);
    if (!pace.send) {
      if ("hold" in pace) await ctx.runMutation(internal.channels.linq.markOutbound, { message_id: args.message_id, status: "held" });
      else await ctx.scheduler.runAfter(pace.retryInMs, internal.channels.linq.deliver, args);
      return;
    }
    try {
      const sent = await sendIntoChat(plan.chatId, plan.body, plan.replyTo);
      await ctx.runMutation(internal.channels.linq.markOutbound, {
        message_id: args.message_id,
        status: "sent",
        linq_message_id: sent.messageId,
        linq_chat_id: sent.chatId,
        line_id: plan.lineId,
      });
      // A chat can fall back to SMS for one message. Leave the card
      // available for the next iMessage in that chat.
      if (sent.service && sent.service.toLowerCase() !== "imessage") return;
    } catch (err) {
      await ctx.runMutation(internal.channels.linq.markOutbound, {
        message_id: args.message_id,
        status: "failed",
        error: err instanceof LinqError ? `${err.message}: ${err.body.slice(0, 200)}` : String((err as Error)?.message ?? err),
      });
      return;
    }
    // Our name and photo show only in chats the card was shared into; Linq
    // asks for at most one share a day, after an outbound message.
    if (!plan.linkId) return;
    const card = { link_id: plan.linkId, chat_id: plan.chatId, day: new Date().toISOString().slice(0, 10) };
    const started = await ctx.runMutation(internal.channels.linq.claimCardShare, card);
    if (started === null) return;
    let shared = false;
    try {
      await shareContactCard(plan.chatId);
      shared = true;
    } catch (err) {
      console.warn("Linq contact card share failed", err instanceof LinqError ? err.status : "network");
    }
    await ctx.runMutation(internal.channels.linq.finishCardShare, { ...card, started_at: started, shared });
  },
});

export const typing = internalAction({
  args: { chat_id: v.string(), on: v.boolean() },
  handler: async (_ctx, args): Promise<void> => {
    await setTyping(args.chat_id, args.on).catch(() => {});
  },
});

export const tapback = internalAction({
  args: { linq_message_id: v.string(), type: v.string() },
  handler: async (_ctx, args): Promise<void> => {
    await react(args.linq_message_id, args.type).catch(() => {});
  },
});
