// The text rail beside phone push (docs/proposals/personal-integrations.md
// section 1, Outbound): a staged alert waits while the person's desktop is
// active, by the same rule push follows (pushRouter.performPushFlush), and
// goes only while what it is about still waits on them. Also the way an agent
// texts its own person (`cast text me`).
import { v } from "convex/values";
import { internalMutation, mutation } from "../functions";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { HOLD_WHILE_ACTIVE_MS, MAX_MACHINE_HOLD_MS, readPresence } from "../pushRouter";
import { ringsPhone, sessionLabel } from "../lib/decisionRing";
import { decisionText } from "../lib/linqProtocol";
import { sendTextNow, textablePhoneLink } from "../lib/textRail";
import { verifyApiToken } from "../apiTokens";
import { bumpWindow } from "../ipRateLimit";

/** Whether a decision text still asks something of this person. */
async function decisionStillWaits(ctx: { db: any }, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<any | null> {
  const d = await ctx.db.get(decisionId);
  if (!d || !ringsPhone(d)) return null;
  const queued = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", d._id)).collect();
  return queued.some((r: any) => String(r.user_id) === String(userId) && r.status === "pending") ? d : null;
}

export async function performTextFlush(ctx: any, messageId: Id<"channel_messages">): Promise<"sent" | "held" | "skipped" | "noop"> {
  const row = await ctx.db.get(messageId);
  if (!row || row.status !== "queued" || !row.user_id) return "noop";
  const now = Date.now();
  if ((row.due_at ?? 0) > now + 1_000) {
    await ctx.scheduler.runAfter(row.due_at - now, internal.channels.textRail.flush, { message_id: messageId });
    return "held";
  }
  const skip = async (error: string) => {
    await ctx.db.patch(row._id, { status: "skipped", error, updated_at: now });
    return "skipped" as const;
  };
  const link = await textablePhoneLink(ctx, row.user_id);
  if (!link) return skip("no textable phone");

  let body = row.body;
  if (row.kind === "decision" && row.decision_id) {
    const d = await decisionStillWaits(ctx, row.decision_id, row.user_id);
    if (!d) return skip("decision no longer waits on this person");
    body = decisionText(d, sessionLabel(await ctx.db.get(d.conversation_id)));
  }
  if (row.kind === "blocked" && row.conversation_id) {
    const conv = await ctx.db.get(row.conversation_id);
    if (!conv || conv.thread_state_status !== "blocked") return skip("session no longer blocked");
  }

  // The push rule: client presence holds once, machine presence holds until
  // the person walks away or the hour ceiling passes.
  const user = await ctx.db.get(row.user_id);
  if (user) {
    const { clientActive, machineActive } = await readPresence(ctx, user, now);
    const capReached = now - row.created_at >= MAX_MACHINE_HOLD_MS;
    if ((machineActive && !capReached) || (!row.deferred && clientActive)) {
      const due = now + HOLD_WHILE_ACTIVE_MS;
      await ctx.db.patch(row._id, { deferred: true, due_at: due, updated_at: now });
      await ctx.scheduler.runAfter(HOLD_WHILE_ACTIVE_MS, internal.channels.textRail.flush, { message_id: messageId });
      return "held";
    }
  }
  await ctx.db.patch(row._id, { status: "sending", body, linq_chat_id: link.linq_chat_id, phone_link_id: link._id, updated_at: now });
  await ctx.scheduler.runAfter(0, internal.channels.linq.deliver, { message_id: messageId });
  return "sent";
}

export const flush = internalMutation({
  args: { message_id: v.id("channel_messages") },
  handler: async (ctx, args) => {
    await performTextFlush(ctx, args.message_id);
  },
});

const RELEASE_PAGE = 200;

/** The line recovered from DELIVERY_LIMITED: what waited goes now, in order,
 *  a page per mutation until none is left. */
export async function releaseHeldTexts(ctx: any): Promise<number> {
  const held = await ctx.db.query("channel_messages").withIndex("by_status", (q: any) => q.eq("status", "held")).take(RELEASE_PAGE);
  held.sort((a: any, b: any) => a.created_at - b.created_at);
  for (const row of held) {
    await ctx.db.patch(row._id, { status: "sending", updated_at: Date.now() });
    await ctx.scheduler.runAfter(0, internal.channels.linq.deliver, { message_id: row._id });
  }
  if (held.length === RELEASE_PAGE) await ctx.scheduler.runAfter(0, internal.channels.textRail.releaseHeld, {});
  return held.length;
}

export const releaseHeld = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    await releaseHeldTexts(ctx);
  },
});

// ── An agent texts its person ───────────────────────────────────────────────

export const TEXT_ME_MAX_CHARS = 1_200;

export type TextMeResult = { ok: true; message_id: Id<"channel_messages"> } | { ok: false; error: string };

/**
 * A text to the caller's own paired phone, and only theirs: there is no
 * recipient argument, so an agent can never text anyone else. Long texts are
 * refused rather than clipped, so the agent decides what to cut.
 */
/** Agent texts one person may get in an hour (`cast text me`). */
export const TEXT_ME_PER_HOUR = 20;
const HOUR_MS = 60 * 60_000;

export async function textMeCore(ctx: any, userId: Id<"users">, args: { body: string; conversation_id?: Id<"conversations"> }): Promise<TextMeResult> {
  const body = args.body.trim();
  if (!body) return { ok: false, error: "Nothing to send" };
  if (body.length > TEXT_ME_MAX_CHARS) return { ok: false, error: `A text can be at most ${TEXT_ME_MAX_CHARS} characters; put the rest in the session and text a pointer` };
  const link = await textablePhoneLink(ctx, userId);
  if (!link) {
    const any = await ctx.db.query("phone_links").withIndex("by_user", (q: any) => q.eq("user_id", userId)).first();
    if (any?.opted_out_at) return { ok: false, error: "Your person texted STOP; codecast does not text them until they text START" };
    return { ok: false, error: "Your person has not paired a phone. They pair one in codecast under Settings > Phone" };
  }
  // Every person shares codecast's one line and its daily volume, so a looping
  // agent may not spend it: a person gets at most this many agent texts an hour.
  const spent = await bumpWindow(ctx.db, `text-me:user:${userId}`, TEXT_ME_PER_HOUR, HOUR_MS);
  if (!spent.ok) {
    const minutes = Math.max(1, Math.ceil((spent.retry_after_ms ?? HOUR_MS) / 60_000));
    return { ok: false, error: `Your person has had ${TEXT_ME_PER_HOUR} texts from agents this hour; try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or leave it in the session` };
  }
  const id = await sendTextNow(ctx, {
    kind: "text",
    body,
    handle: link.handle,
    user_id: userId,
    phone_link_id: link._id,
    linq_chat_id: link.linq_chat_id,
    ...(args.conversation_id ? { conversation_id: args.conversation_id } : {}),
  });
  return { ok: true, message_id: id };
}

export const textMe = internalMutation({
  args: { user_id: v.id("users"), body: v.string(), conversation_id: v.optional(v.id("conversations")) },
  handler: async (ctx, args): Promise<TextMeResult> => textMeCore(ctx, args.user_id, args),
});

/** `cast text me "<msg>"` (POST /cli/text/me). The token's own person is the only recipient. */
export const textMeFromCli = mutation({
  args: { api_token: v.string(), body: v.string(), session_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<TextMeResult> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { ok: false, error: "Unauthorized" };
    let conversationId: Id<"conversations"> | undefined;
    if (args.session_id) {
      const conv = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id)).first();
      if (conv && String(conv.user_id) === String(auth.userId)) conversationId = conv._id;
    }
    return textMeCore(ctx, auth.userId, { body: args.body, conversation_id: conversationId });
  },
});
