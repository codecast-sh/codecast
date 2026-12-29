// The inbound half of codecast's Linq line (docs/proposals/personal-integrations.md
// section 1): the signed webhook, pairing a person's phone, STOP/START/HELP,
// the one line strangers get, a paired person's text into their personal
// anchor, a numbered reply answering a decision card, and the reconciler that
// replays what the webhook missed.
//
// Order for every inbound text: dedupe on Linq's message id, compliance
// words, pairing codes, then the person. Nothing here classifies or routes a
// text beyond that: the anchor acts on it through its general tools.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { httpAction, type MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery, mutation, query } from "../functions";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  HELP_REPLY,
  PAIR_CODE_BAD_REPLY,
  PAIR_CODE_TTL_MS,
  PAIR_CONFLICT_REPLY,
  pairedReply,
  pairTokenIn,
  newPairToken,
  hashPairToken,
  START_REPLY,
  STOP_REPLY,
  answerableByNumber,
  complianceWord,
  hashPairCode,
  linqEventName,
  newPairCode,
  normalizeHandle,
  optionNumberIn,
  pairCodeIn,
  parseLinqEvent,
  strangerReply,
  verifyLinqSignature,
  appOrigin,
  agentTextWords,
  REPLY_WINDOW_MS,
  type LinqInbound,
} from "../lib/linqProtocol";
import { memberHandle } from "@codecast/shared/chat";
import { formatAnchorText, formatTextReply } from "@codecast/shared/contracts/textArrival";
import { PERSONAL_DATA_BLOCK_WORDS, personalDataAccess, type PersonalDataBlock } from "../lib/personalData";
import { changePhoneConsent, deletePhoneLink, phoneOptOut } from "../accountDelete";
import { sendTextNow } from "../lib/textRail";
import { findExistingAnchor } from "../anchors";
import { enqueuePendingMessage } from "../pendingMessages";
import { answerCore } from "../sessionDecisions";
import { releaseHeldTexts } from "./textRail";
import { bumpWindow, windowSpent } from "../ipRateLimit";
import { listChats, listMessages, type LinqMessageRow } from "./linq";

// ── Webhook ─────────────────────────────────────────────────────────────────

export const LINQ_WEBHOOK_PATH = "/linq/webhook";

/** POST /linq/webhook: verified, then handled in one mutation. Linq retries anything but a 2xx. */
export const linqWebhook = httpAction(async (ctx, request) => {
  const rawBody = await request.text();
  const check = await verifyLinqSignature({
    secret: process.env.LINQ_WEBHOOK_SECRET,
    signature: request.headers.get("x-webhook-signature"),
    timestamp: request.headers.get("x-webhook-timestamp"),
    rawBody,
  });
  if (!check.ok) return Response.json({ error: check.error }, { status: check.status });
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const event = linqEventName(body, request.headers.get("x-webhook-event"));
  if (!event) return Response.json({ error: "No event type" }, { status: 400 });
  const result: HandleResult = await ctx.runMutation(internal.channels.linqInbound.handleEvent, { event, data: body.data ?? {} });
  return Response.json(result);
});

// ── Events ──────────────────────────────────────────────────────────────────

export type HandleResult = { outcome: string };

export const handleEvent = internalMutation({
  args: { event: v.string(), data: v.any() },
  handler: async (ctx, args): Promise<HandleResult> => handleLinqEvent(ctx, args.event, args.data),
});

export async function handleLinqEvent(ctx: any, name: string, data: any): Promise<HandleResult> {
  const event = parseLinqEvent(name, data);
  const now = Date.now();
  if (event.kind === "received") return { outcome: await handleInbound(ctx, event, now) };
  if (event.kind === "status" || event.kind === "failed") {
    if (!event.id) return { outcome: "no_id" };
    const row = await ctx.db.query("channel_messages").withIndex("by_linq_message_id", (q: any) => q.eq("linq_message_id", event.id)).first();
    if (!row || row.direction !== "outbound") return { outcome: "unknown_message" };
    if (event.kind === "failed") {
      await ctx.db.patch(row._id, { status: "failed", error: event.reason ?? `code ${event.code ?? "?"}`, updated_at: now });
      return { outcome: "failed" };
    }
    // Read is past delivered; a late delivered never moves a read row back.
    if (row.status === "read" || (row.status === "delivered" && event.status === "delivered")) return { outcome: "unchanged" };
    await ctx.db.patch(row._id, { status: event.status, updated_at: now });
    return { outcome: event.status };
  }
  if (event.kind === "line_status") {
    const phone = normalizeHandle(event.phone);
    if (!phone || !event.state) return { outcome: "no_state" };
    const lines = await ctx.db.query("linq_lines").collect();
    const line = lines.find((l: any) => l.phone_number === phone);
    if (!line) return { outcome: "not_our_line" };
    const wasLimited = line.reputation_state === "DELIVERY_LIMITED";
    await ctx.db.patch(line._id, { reputation_state: event.state, updated_at: now });
    if (wasLimited && event.state !== "DELIVERY_LIMITED") await releaseHeldTexts(ctx);
    return { outcome: `line_${event.state.toLowerCase()}` };
  }
  return { outcome: "ignored" };
}

async function activeLine(ctx: any): Promise<any | null> {
  return ctx.db.query("linq_lines").withIndex("by_active", (q: any) => q.eq("active", true)).first();
}

async function handleInbound(ctx: any, e: LinqInbound, now: number): Promise<string> {
  if (!e.id) return "no_id";
  const seen = await ctx.db.query("channel_messages").withIndex("by_linq_message_id", (q: any) => q.eq("linq_message_id", e.id)).first();
  if (seen) return "duplicate";
  if (e.fromMe) return "own_message";
  const line = await activeLine(ctx);
  // A shared Linq account: a text that reached some other line, or that does
  // not say which line it reached, is not ours to answer.
  if (!line || normalizeHandle(e.lineHandle) !== line.phone_number) return "not_our_line";
  const handle = normalizeHandle(e.handle);

  const links: any[] = handle ? await ctx.db.query("phone_links").withIndex("by_handle", (q: any) => q.eq("handle", handle)).collect() : [];
  const verified = links.find((l) => l.verified_at) ?? null;

  // Redact credentials even in ignored groups and opted-out chats. Six digits
  // from a paired phone are a reply, unless a code for that number is waiting.
  const token = pairTokenIn(e.text);
  const awaitsCode = !verified || links.some((l) => l.pair_code_hash && l.pair_code_expires_at > now);
  const code = awaitsCode ? pairCodeIn(e.text) : null;
  const inbound = await ctx.db.insert("channel_messages", {
    direction: "inbound",
    kind: "text",
    status: "received",
    linq_message_id: e.id,
    ...(e.chatId ? { linq_chat_id: e.chatId } : {}),
    ...(handle ? { handle } : {}),
    body: token || code ? "[pairing code]" : e.text,
    ...(e.replyTo ? { reply_to: e.replyTo } : {}),
    created_at: now,
    updated_at: now,
  });
  const settle = (patch: Record<string, unknown>) => ctx.db.patch(inbound, { ...patch, updated_at: Date.now() });
  // Group chats are phase 4; a text with no sender or no chat cannot be answered.
  if (e.isGroup || !handle || !e.chatId) {
    await settle({ status: "ignored" });
    return e.isGroup ? "group" : "unanswerable";
  }
  const reply = (fields: { kind: any; body: string; user_id?: Id<"users">; phone_link_id?: Id<"phone_links">; decision_id?: Id<"session_decisions"> }) =>
    sendTextNow(ctx, { handle, linq_chat_id: e.chatId, reply_to: e.id, ...fields });

  // 1. Compliance, before anything else sees the text.
  const word = complianceWord(e.text);
  if (word) {
    if (word !== "help") await changePhoneConsent(ctx, handle, word);
    if (word === "stop") for (const l of links) await ctx.db.patch(l._id, { opted_out_at: now, updated_at: now });
    if (word === "start") for (const l of links) if (l.opted_out_at) await ctx.db.patch(l._id, { opted_out_at: undefined, updated_at: now });
    await settle({ status: "ignored", kind: "compliance", ...(verified ? { user_id: verified.user_id, phone_link_id: verified._id } : {}) });
    await reply({
      kind: "compliance",
      body: word === "stop" ? STOP_REPLY : word === "start" ? START_REPLY : HELP_REPLY,
      ...(verified ? { user_id: verified.user_id, phone_link_id: verified._id } : {}),
    });
    return word;
  }
  if (verified && e.text.trim().toUpperCase() === "UNPAIR") {
    await clearPairing(ctx, verified.user_id);
    await settle({ status: "ignored", kind: "pairing", user_id: verified.user_id });
    await reply({ kind: "compliance", body: "This phone is no longer paired with codecast.", user_id: verified.user_id });
    return "unpaired";
  }
  // Before a number pairs, there may be no phone link to carry its STOP.
  if (links.some((l) => l.opted_out_at) || await phoneOptOut(ctx, handle)) {
    await settle({ status: "ignored" });
    const asked = token ? await livePairToken(ctx, token, now) : null;
    if (asked && !asked.opted_out) await ctx.db.patch(asked._id, { opted_out: true });
    return "opted_out";
  }

  // 2. The sender proves control of this phone. A legacy code is valid
  // only for the number named by its issuer.
  if (token || code) {
    await settle({ status: "ignored", kind: "pairing" });
    const key = `linq-pair:wrong:${handle}`;
    if (await windowSpent(ctx.db, key, WRONG_CODES_PER_HOUR, HOUR_MS) !== null) return "pair_limited";
    let owner: Id<"users"> | undefined;
    if (token && !handle.includes("@")) {
      owner = (await livePairToken(ctx, token, now))?.user_id;
    } else if (code) {
      const hash = await hashPairCode(handle, code);
      owner = links.find((l) => l.pair_code_hash === hash && l.pair_code_expires_at > now)?.user_id;
    }
    const user = owner && await ctx.db.get(owner);
    if (!owner || !user) {
      await bumpWindow(ctx.db, key, WRONG_CODES_PER_HOUR, HOUR_MS);
      await reply({ kind: "pairing", body: PAIR_CODE_BAD_REPLY });
      return "pair_code_bad";
    }
    if (links.some((l) => l.verified_at && l.user_id !== owner)) {
      await bumpWindow(ctx.db, key, WRONG_CODES_PER_HOUR, HOUR_MS);
      await reply({ kind: "pairing", body: PAIR_CONFLICT_REPLY });
      return "pair_conflict";
    }
    const prior = await clearPairing(ctx, owner);
    const phone_link_id = await ctx.db.insert("phone_links", {
      user_id: owner, handle, linq_chat_id: e.chatId, verified_at: now, created_at: now, updated_at: now,
      text_decisions: prior?.text_decisions,
      text_blocked: prior?.text_blocked,
      text_deploy_failed: prior?.text_deploy_failed,
      text_from_team: prior?.text_from_team,
    });
    await settle({ user_id: owner, phone_link_id });
    await reply({ kind: "pairing", body: pairedReply(user), user_id: owner, phone_link_id });
    return "paired";
  }

  // 3. A number nobody paired: one fixed reply, ever, and nothing wakes.
  if (!verified) {
    await settle({ status: "ignored" });
    const told = await ctx.db.query("channel_messages").withIndex("by_handle_kind", (q: any) => q.eq("handle", handle).eq("kind", "stranger")).first();
    if (told) return "stranger_quiet";
    await reply({ kind: "stranger", body: strangerReply() });
    return "stranger";
  }

  // 4. The person.
  const userId: Id<"users"> = verified.user_id;
  if (verified.linq_chat_id !== e.chatId) await ctx.db.patch(verified._id, { linq_chat_id: e.chatId, updated_at: now });
  await settle({ user_id: userId, phone_link_id: verified._id });
  const replyTo = e.replyTo
    ? await ctx.db.query("channel_messages").withIndex("by_linq_message_id", (q: any) => q.eq("linq_message_id", e.replyTo)).first()
    : null;
  // Only a text codecast sent this person names a decision: a reply to anyone
  // else's card (a forwarded text, a shared chat) answers nothing.
  const repliedDecision: Id<"session_decisions"> | undefined =
    replyTo?.direction === "outbound" && String(replyTo.user_id ?? "") === String(userId) ? replyTo.decision_id : undefined;
  const personReply = (kind: any, body: string, decision_id?: Id<"session_decisions">) =>
    reply({ kind, body, user_id: userId, phone_link_id: verified._id, ...(decision_id ? { decision_id } : {}) });

  // A reply to an agent's text goes back to the session that sent it: an
  // iMessage reply to that text, or the next text within the reply window
  // with nothing said in between. It outranks a bare number, so "2" answering
  // an agent's "1 or 2?" reaches that agent, not some open decision.
  const thread = repliedDecision ? null : await replyTarget(ctx, userId, inbound, replyTo, now);

  // A bare number answers the decision text it replies to, else the latest one still open.
  const n = thread ? null : optionNumberIn(e.text);
  if (n !== null) {
    const target = repliedDecision ?? (await latestOpenDecisionText(ctx, userId));
    const d = target ? await ctx.db.get(target) : null;
    if (d) {
      if (d.status !== "pending") {
        await settle({ status: "ignored", decision_id: d._id });
        await personReply("answer", `${d.short_id ?? "That decision"} was already ${d.status}.`, d._id);
        return "decision_closed";
      }
      if (answerableByNumber(d)) {
        if (n < 1 || n > d.options.length) {
          await settle({ status: "ignored", decision_id: d._id });
          await personReply("answer", `Pick a number from 1 to ${d.options.length}.`, d._id);
          return "decision_out_of_range";
        }
        const r = await answerCore(ctx, { userId, texted: true }, { decision_id: d.short_id ?? String(d._id), answer_index: n - 1 });
        if (r?.error) {
          await settle({ status: "ignored", decision_id: d._id, error: String(r.error) });
          await personReply("answer", `Couldn't answer ${d.short_id ?? "it"}: ${r.error}`, d._id);
          return "decision_refused";
        }
        await settle({ status: "answered", decision_id: d._id });
        await personReply("answer", `Answered${d.short_id ? ` ${d.short_id}` : ""}: ${d.options[n - 1].label}`, d._id);
        return "decision_answered";
      }
    }
  }

  if (thread) {
    const conv = await ctx.db.get(thread.conversation_id);
    if (conv) {
      const me = await ctx.db.get(userId);
      const toSelf = String(thread.from_user_id ?? conv.user_id) === String(userId);
      const pendingId = await enqueuePendingMessage(ctx, conv, userId, {
        content: formatTextReply({ fromName: me?.name, handle: (me && memberHandle(me)) || undefined, toSelf, asked: agentTextWords(thread.body), body: e.text }),
        client_id: `linq:${e.id}`,
        human: true,
      });
      await settle({ status: "delivered_to_session", conversation_id: conv._id, pending_message_id: pendingId, ...(thread.linq_message_id ? { reply_to: thread.linq_message_id } : {}) });
      await ctx.scheduler.runAfter(0, internal.channels.linq.tapback, { linq_message_id: e.id, type: "like" });
      return "delivered_to_session";
    }
  }

  // A free-form text reaches the anchor (sd-5122). The line's switch can point
  // texts at the app instead, should the free-form path need to close.
  if (line && line.free_form_to_anchor === false) {
    await settle({ status: "ignored", kind: "text" });
    await personReply("pointer", `Open codecast to reach your agents: ${appOrigin()}`);
    return "pointer";
  }

  const anchor = await findExistingAnchor(ctx, { scope_type: "user", scope_user_id: userId });
  const conversation = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
  const access = conversation ? await personalDataAccess(ctx, conversation, userId) : null;
  if (!conversation || !access?.ok) {
    const reason: PersonalDataBlock | "no_anchor" = !conversation ? "no_anchor" : (access as { ok: false; reason: PersonalDataBlock }).reason;
    await settle({ status: "refused", error: reason, ...(conversation ? { conversation_id: conversation._id } : {}) });
    if (verified.last_refusal === reason) return `refused_${reason}_quiet`;
    await ctx.db.patch(verified._id, { last_refusal: reason, updated_at: now });
    await personReply("refusal", refusalText(reason));
    return `refused_${reason}`;
  }

  const user = await ctx.db.get(userId);
  const decision = repliedDecision ? await ctx.db.get(repliedDecision) : null;
  const pendingId = await enqueuePendingMessage(ctx, conversation, userId, {
    content: anchorMessage({ name: user?.name, handle, body: e.text, decision }),
    client_id: `linq:${e.id}`,
    human: true,
  });
  await settle({ status: "delivered_to_anchor", conversation_id: conversation._id, pending_message_id: pendingId, ...(decision ? { decision_id: decision._id } : {}) });
  if (verified.last_refusal) await ctx.db.patch(verified._id, { last_refusal: undefined, updated_at: now });
  // A tapback says it arrived; the anchor's own reply comes later by text.
  await ctx.scheduler.runAfter(0, internal.channels.linq.tapback, { linq_message_id: e.id, type: "like" });
  return "delivered";
}

/** Outbound kinds a person's reply can answer: an agent's text, or a session that went blocked. */
const THREADED_KINDS = new Set(["text", "blocked"]);
const THREAD_MAX_AGE_MS = 7 * 86_400_000;

/**
 * The agent text this inbound answers, if any: the one it replies to in
 * iMessage, else the newest agent text in this chat when it is under the reply
 * window old and nothing else was said or asked since. A reply that already
 * went to a session keeps the thread for the person's next line, but only
 * while the agent's text is inside the window: a thread never outlives it, so
 * a person's later texts reach their own agent, never a teammate's session.
 */
export async function replyTarget(ctx: any, userId: Id<"users">, inbound: Id<"channel_messages">, replyTo: any | null, now: number): Promise<any | null> {
  const threaded = (r: any) => r?.direction === "outbound" && THREADED_KINDS.has(r.kind) && !!r.conversation_id && String(r.user_id) === String(userId);
  if (replyTo) return threaded(replyTo) && now - replyTo.created_at < THREAD_MAX_AGE_MS ? replyTo : null;
  const recent = await ctx.db
    .query("channel_messages")
    .withIndex("by_user_created", (q: any) => q.eq("user_id", userId).gte("created_at", now - REPLY_WINDOW_MS))
    .order("desc")
    .take(20);
  for (const r of recent) {
    if (String(r._id) === String(inbound)) continue;
    if (r.direction === "inbound") {
      if (r.status !== "delivered_to_session" || !r.reply_to) return null;
      const asked = await ctx.db.query("channel_messages").withIndex("by_linq_message_id", (q: any) => q.eq("linq_message_id", r.reply_to)).first();
      return threaded(asked) && now - asked.created_at < REPLY_WINDOW_MS ? asked : null;
    }
    if (r.decision_id) return null;
    if (threaded(r) && ["sent", "delivered", "read"].includes(r.status)) return r;
  }
  return null;
}

async function latestOpenDecisionText(ctx: any, userId: Id<"users">): Promise<Id<"session_decisions"> | null> {
  const recent = await ctx.db
    .query("channel_messages")
    .withIndex("by_user_created", (q: any) => q.eq("user_id", userId).gte("created_at", Date.now() - 7 * 86_400_000))
    .order("desc")
    .take(50);
  for (const r of recent) {
    if (r.direction !== "outbound" || r.kind !== "decision" || !r.decision_id) continue;
    if (!["sent", "delivered", "read"].includes(r.status)) continue;
    const d = await ctx.db.get(r.decision_id);
    if (d?.status === "pending") return d._id;
  }
  return null;
}

export function refusalText(reason: PersonalDataBlock | "no_anchor"): string {
  if (reason === "no_anchor") {
    return "Your text didn't reach an agent: you don't have a personal agent yet. Set one up in codecast, keep it private, and text again.";
  }
  return `Your text didn't reach your personal agent. ${PERSONAL_DATA_BLOCK_WORDS[reason]} Texts only go to a session nobody else can read, so make your personal agent private in codecast and text again.`;
}

/** What the anchor reads: that this came by text to codecast's number, and that its reply goes back by text. */
export function anchorMessage(opts: { name?: string; handle: string; body: string; decision?: { _id: any; short_id?: string; question: string } | null }): string {
  const d = opts.decision;
  return formatAnchorText({ ...opts, decision: d ? { short_id: d.short_id, id: String(d._id), question: d.question } : null });
}

// ── Pairing and settings (Settings > Phone) ─────────────────────────────────

/** Issues a 6-digit code for the signed-in person and a number; they text it to codecast's number within 15 minutes. */
export const startPairing = mutation({
  args: { handle: v.string() },
  handler: async (ctx, args): Promise<{ code: string; expires_at: number; line: string | null }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const handle = normalizeHandle(args.handle);
    if (!handle || handle.includes("@")) throw new Error("Enter a phone number with its country code, like +1 415 555 0100");
    return issuePairCode(ctx, userId, handle);
  },
});

/** Cancel any outstanding attempts as part of the same write as a
 * successful pairing or unpair. Return the old settings for replacement. */
async function clearPairing(ctx: MutationCtx, userId: Id<"users">) {
  const links = await ctx.db.query("phone_links").withIndex("by_user", (q) => q.eq("user_id", userId)).collect();
  for (const link of links) await deletePhoneLink(ctx, link);
  const token = await ctx.db.query("phone_pair_tokens").withIndex("by_user", (q) => q.eq("user_id", userId)).unique();
  if (token) await ctx.db.delete(token._id);
  return links.find((l) => l.verified_at) ?? links[0];
}

async function livePairToken(ctx: any, token: string, now: number): Promise<Doc<"phone_pair_tokens"> | null> {
  const hash = await hashPairToken(token);
  const row = await ctx.db.query("phone_pair_tokens").withIndex("by_hash", (q: any) => q.eq("token_hash", hash)).unique();
  return row && row.expires_at > now ? row : null;
}

export const startTokenPairing = mutation({
  args: {},
  handler: async (ctx): Promise<{ token: string; expires_at: number; line: string; pairing_id: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const line = await activeLine(ctx);
    if (!line) throw new Error("Text messages are unavailable.");
    await spendPairingBudget(ctx, userId);
    const token = newPairToken();
    const expires_at = Date.now() + PAIR_CODE_TTL_MS;
    const fields = { user_id: userId, token_hash: await hashPairToken(token), expires_at };
    const old = await ctx.db.query("phone_pair_tokens").withIndex("by_user", (q) => q.eq("user_id", userId)).unique();
    // The fresh row ID lets another panel retire an obsolete QR code.
    if (old) await ctx.db.delete(old._id);
    const pairing_id = await ctx.db.insert("phone_pair_tokens", fields);
    return { token, expires_at, line: line.phone_number, pairing_id };
  },
});

/** A delayed cancel from one panel must leave a newer attempt intact. */
export const cancelTokenPairing = mutation({
  args: { pairing_id: v.string() },
  handler: async (ctx, { pairing_id }): Promise<boolean> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const token = await ctx.db.query("phone_pair_tokens").withIndex("by_user", (q) => q.eq("user_id", userId)).unique();
    if (!token || token._id !== pairing_id) return false;
    await ctx.db.delete(token._id);
    return true;
  },
});

export const WRONG_CODES_PER_HOUR = 5;
export const PAIR_CODES_PER_USER_PER_HOUR = 5;
export const PAIR_CODES_PER_NUMBER_PER_HOUR = 3;
const HOUR_MS = 60 * 60_000;

async function spendPairingBudget(ctx: MutationCtx, userId: Id<"users">, handle?: string) {
  const budgets: [string, number][] = [[`linq-pair:user:${userId}`, PAIR_CODES_PER_USER_PER_HOUR]];
  if (handle) budgets.push([`linq-pair:number:${handle}`, PAIR_CODES_PER_NUMBER_PER_HOUR]);
  const waits = await Promise.all(budgets.map(([key, max]) => windowSpent(ctx.db, key, max, HOUR_MS)));
  const wait = Math.max(...waits.map((w) => w ?? 0));
  if (wait) {
    const minutes = Math.ceil(wait / 60_000);
    throw new Error(`Too many pairing codes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
  }
  for (const [key, max] of budgets) await bumpWindow(ctx.db, key, max, HOUR_MS);
}

export async function issuePairCode(ctx: any, userId: Id<"users">, handle: string): Promise<{ code: string; expires_at: number; line: string | null }> {
  await spendPairingBudget(ctx, userId, handle);
  const now = Date.now();
  const code = newPairCode();
  const expires_at = now + PAIR_CODE_TTL_MS;
  const fields = { pair_code_hash: await hashPairCode(handle, code), pair_code_expires_at: expires_at, updated_at: now };
  const mine = (await ctx.db.query("phone_links").withIndex("by_user", (q: any) => q.eq("user_id", userId)).collect()).find((l: any) => l.handle === handle);
  if (mine) await ctx.db.patch(mine._id, fields);
  else await ctx.db.insert("phone_links", { user_id: userId, handle, created_at: now, ...fields });
  const line = await activeLine(ctx);
  return { code, expires_at, line: line?.phone_number ?? null };
}

export const unpair = mutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    await clearPairing(ctx, userId);
  },
});

export const updateTextSettings = mutation({
  args: { text_decisions: v.optional(v.boolean()), text_blocked: v.optional(v.boolean()), text_deploy_failed: v.optional(v.boolean()), text_from_team: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<void> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    for (const l of await ctx.db.query("phone_links").withIndex("by_user", (q) => q.eq("user_id", userId)).collect()) {
      await ctx.db.patch(l._id, { ...args, updated_at: Date.now() });
    }
  },
});

/**
 * Settings > Phone, flat so each field reconciles on its own against the
 * store's draft (both apps hold it as the `myPhone` singleton). Never the
 * code itself. `agent_block` says why a text would not reach the person's
 * personal agent (the same check the webhook runs before it delivers), null
 * when it would; `agent_id` is that agent's conversation, for the fix.
 */
export type MyPhone = {
  line: string | null;
  handle: string | null;
  verified: boolean;
  opted_out: boolean;
  pairing_until: number | null;
  pairing_id?: string | null;
  /** The current code was sent from a phone that texted STOP. */
  pairing_opted_out?: boolean;
  text_decisions: boolean;
  text_blocked: boolean;
  text_deploy_failed: boolean;
  text_from_team: boolean;
  agent_id: Id<"conversations"> | null;
  agent_block: PersonalDataBlock | "no_anchor" | null;
};

export const myPhone = query({
  args: {},
  handler: async (ctx): Promise<MyPhone | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const links = await ctx.db.query("phone_links").withIndex("by_user", (q) => q.eq("user_id", userId)).collect();
    const l = links.find((link) => link.verified_at) ?? links[0];
    const token = await ctx.db.query("phone_pair_tokens").withIndex("by_user", (q) => q.eq("user_id", userId)).unique();
    const until = Math.max(token?.expires_at ?? 0, ...links.map((link) => link.pair_code_expires_at ?? 0));
    const line = await ctx.db.query("linq_lines").withIndex("by_active", (q) => q.eq("active", true)).first();
    const anchor = await findExistingAnchor(ctx, { scope_type: "user", scope_user_id: userId });
    const conversation = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id as Id<"conversations">) : null;
    const access = conversation ? await personalDataAccess(ctx, conversation, userId) : null;
    return {
      line: line?.phone_number ?? null,
      handle: l?.handle ?? null,
      verified: !!l?.verified_at,
      opted_out: !!l?.opted_out_at,
      pairing_until: until > Date.now() ? until : null,
      pairing_id: token && token.expires_at > Date.now() ? token._id : null,
      pairing_opted_out: !!token?.opted_out && token.expires_at > Date.now(),
      text_decisions: l?.text_decisions ?? true,
      text_blocked: l?.text_blocked ?? true,
      text_deploy_failed: l?.text_deploy_failed ?? false,
      text_from_team: l?.text_from_team ?? true,
      agent_id: conversation?._id ?? null,
      agent_block: !conversation ? "no_anchor" : access && !access.ok ? access.reason : null,
    };
  },
});

/** Sets codecast's line (run by hand once the Linq rep assigns it): the one active row. */
export const setLine = internalMutation({
  args: { phone_number: v.string(), linq_id: v.optional(v.string()), free_form_to_anchor: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Id<"linq_lines">> => {
    const phone = normalizeHandle(args.phone_number);
    if (!phone) throw new Error("not a phone number");
    const now = Date.now();
    const lines = await ctx.db.query("linq_lines").collect();
    for (const l of lines) if (l.active && l.phone_number !== phone) await ctx.db.patch(l._id, { active: false, updated_at: now });
    const existing = lines.find((l) => l.phone_number === phone);
    const patch = { active: true, updated_at: now, ...(args.linq_id ? { linq_id: args.linq_id } : {}), ...(args.free_form_to_anchor !== undefined ? { free_form_to_anchor: args.free_form_to_anchor } : {}) };
    if (existing) {
      await ctx.db.patch(existing._id, patch);
      return existing._id;
    }
    return ctx.db.insert("linq_lines", { phone_number: phone, reputation_state: "HEALTHY", created_at: now, ...patch });
  },
});

// ── Reconciler ──────────────────────────────────────────────────────────────

type ReconcileState = { line_id: Id<"linq_lines">; phone_number: string; since: string | null; cursors: Record<string, string> } | null;

export const reconcileState = internalQuery({
  args: {},
  handler: async (ctx): Promise<ReconcileState> => {
    const line = await ctx.db.query("linq_lines").withIndex("by_active", (q) => q.eq("active", true)).first();
    if (!line) return null;
    return { line_id: line._id, phone_number: line.phone_number, since: line.reconcile_since ?? null, cursors: line.reconcile_chat_cursors ?? {} };
  },
});

/**
 * The cursors kept are the chats this run read and the chats a paired person
 * owns; any other chat's cursor goes, so the record never outgrows the line's
 * people. A dropped chat that wakes again is read whole once, and every
 * message it replays dedupes on Linq's id.
 */
export const saveReconcileState = internalMutation({
  args: { line_id: v.id("linq_lines"), since: v.optional(v.string()), cursors: v.record(v.string(), v.string()), read: v.array(v.string()) },
  handler: async (ctx, args): Promise<void> => {
    const read = new Set(args.read);
    const kept: Record<string, string> = {};
    for (const [chat, cursor] of Object.entries(args.cursors)) {
      const owned = read.has(chat) || (await ctx.db.query("phone_links").withIndex("by_linq_chat", (q) => q.eq("linq_chat_id", chat)).first());
      if (owned) kept[chat] = cursor;
    }
    await ctx.db.patch(args.line_id, {
      ...(args.since ? { reconcile_since: args.since } : {}),
      reconcile_chat_cursors: kept,
      reconciled_at: Date.now(),
      updated_at: Date.now(),
    });
  },
});

export type ReconcileResult = { chats: number; messages: number; statuses: number; errors: string[]; advanced: boolean; skipped?: string };

/**
 * Every 10 minutes: chats on codecast's line updated since the cursor,
 * newest first, and each chat's messages back to the last one seen, replayed
 * oldest first through the same handler the webhook uses (which dedupes).
 * Any error leaves the outer cursor where it was, so the next run sees the
 * same window; a chat that failed keeps its own cursor too.
 */
export const reconcile = internalAction({
  args: {},
  handler: async (ctx): Promise<ReconcileResult> => {
    const result: ReconcileResult = { chats: 0, messages: 0, statuses: 0, errors: [], advanced: false };
    if (!process.env.LINQ_API_KEY) return { ...result, skipped: "no key" };
    const state: ReconcileState = await ctx.runQuery(internal.channels.linqInbound.reconcileState, {});
    if (!state) return { ...result, skipped: "no line" };
    const startedAt = new Date().toISOString();
    const cursors = { ...state.cursors };
    const active: string[] = [];
    try {
      let cursor: string | undefined;
      outer: while (true) {
        const page = await listChats({ from: state.phone_number, cursor });
        for (const chat of page.chats ?? []) {
          if (state.since && chat.updated_at <= state.since) break outer;
          if (!chat.is_group) active.push(chat.id);
        }
        cursor = page.next_cursor;
        if (!cursor || (page.chats ?? []).length === 0) break;
      }
    } catch (err) {
      result.errors.push(`listChats: ${String((err as Error)?.message ?? err)}`);
    }
    for (const chatId of active) {
      result.chats++;
      try {
        const fresh: LinqMessageRow[] = [];
        let latest: string | undefined;
        let cursor: string | undefined;
        page: while (true) {
          const res = await listMessages(chatId, { cursor });
          for (const m of res.messages ?? []) {
            latest ??= m.id;
            if (m.id === cursors[chatId]) break page;
            fresh.push(m);
          }
          cursor = res.next_cursor;
          if (!cursor || (res.messages ?? []).length === 0) break;
        }
        for (const m of fresh.reverse()) {
          if (!m.is_from_me) {
            await ctx.runMutation(internal.channels.linqInbound.handleEvent, {
              event: "message.received",
              data: {
                id: m.id,
                parts: m.parts ?? [],
                sender_handle: m.from_handle ? { handle: m.from_handle.handle } : undefined,
                chat: { id: chatId, is_group: false, owner_handle: { handle: state.phone_number } },
                ...(m.reply_to ? { reply_to: m.reply_to } : {}),
              },
            });
            result.messages++;
          } else if (m.is_read || m.is_delivered) {
            await ctx.runMutation(internal.channels.linqInbound.handleEvent, { event: m.is_read ? "message.read" : "message.delivered", data: { id: m.id } });
            result.statuses++;
          }
        }
        if (latest) cursors[chatId] = latest;
      } catch (err) {
        result.errors.push(`chat ${chatId}: ${String((err as Error)?.message ?? err)}`);
      }
    }
    result.advanced = result.errors.length === 0;
    await ctx.runMutation(internal.channels.linqInbound.saveReconcileState, {
      line_id: state.line_id,
      ...(result.advanced ? { since: startedAt } : {}),
      cursors,
      read: active,
    });
    return result;
  },
});
