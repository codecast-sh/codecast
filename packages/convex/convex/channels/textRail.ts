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
import { queueRowWaits, ringsPhone, sessionLabel } from "../lib/decisionRing";
import { agentTextBody, askRepeatsCard, decisionText } from "../lib/linqProtocol";
import { matchHandle, teamRoster } from "../lib/mentionResolve";
import { memberHandle } from "@codecast/shared/chat";
import { sendTextNow, textablePhoneLink, textKindOn } from "../lib/textRail";
import { verifyApiToken } from "../apiTokens";
import { bumpWindow } from "../ipRateLimit";

/** Whether a decision text still asks something of this person. */
async function decisionStillWaits(ctx: { db: any }, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<any | null> {
  const d = await ctx.db.get(decisionId);
  if (!d || !ringsPhone(d)) return null;
  const queued = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", d._id)).collect();
  return queued.some((r: any) => queueRowWaits(r, userId)) ? d : null;
}

/**
 * Where the text of this session's own card stands, when that card asks what
 * the blocked pin asks (askRepeatsCard). "arrived": on the person's phone.
 * "sent": handed over, not yet confirmed there. "coming": queued, on its way,
 * or with the readers, who may yet pass it. Null when no card speaks for the
 * ask: an unrelated one, one the readers refused, or one whose text failed.
 */
async function cardTextFor(ctx: { db: any }, conversationId: Id<"conversations">, ask: string, userId: Id<"users">, link: any): Promise<"arrived" | "sent" | "coming" | null> {
  const cards = async (status: string) =>
    (await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect())
      .filter((d: any) => askRepeatsCard(ask, d));
  const found = new Set<string>();
  for (const d of await cards("pending")) {
    if (!(await decisionStillWaits(ctx, d._id, userId))) continue;
    const texts = await ctx.db.query("channel_messages").withIndex("by_decision", (q: any) => q.eq("decision_id", d._id)).collect();
    for (const r of texts) if (r.direction === "outbound" && r.user_id === userId) found.add(r.status);
  }
  if (found.has("delivered") || found.has("read")) return "arrived";
  if (found.has("sent")) return "sent";
  if (found.has("queued") || found.has("sending") || found.has("held")) return "coming";
  if (!textKindOn(link, "decision")) return null;
  // The people it will ask are on the card, so one meant for somebody else holds nobody's text.
  const mayPass = (d: any) =>
    ringsPhone({ ...d, status: "pending" }) &&
    (d.asked_user_ids ?? [d.user_id]).some((id: any) => String(id) === String(userId)) &&
    !(d.checks ?? []).some((c: any) => c.verdict !== "pass");
  return (await cards("checking")).some(mayPass) ? "coming" : null;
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
  // A blocked session texts its ask (the row's body, lib/textRail) once: a pin
  // rewritten around the same ask is not news. Stamped only when a text goes,
  // so an ask that was skipped can still be sent when it comes back.
  let ask: string | null = null;
  if (row.kind === "blocked" && row.conversation_id) {
    const conv = await ctx.db.get(row.conversation_id);
    if (!conv || conv.thread_state_status !== "blocked") return skip("session no longer blocked");
    ask = row.body as string;
    if (conv.texted_ask === ask) return skip("already texted this ask");
    // A session that posts a card and then pins itself blocked on it asks once: the card's text is the one they can
    // answer. Until that text is on the phone this one waits beside it, and goes if the card's never does.
    const card = await cardTextFor(ctx, conv._id, ask, row.user_id, link);
    const waited = now - row.created_at >= MAX_MACHINE_HOLD_MS;
    if (card === "arrived" || (card === "sent" && waited)) return skip("its decision card texts this ask");
    if (card && !waited) {
      await ctx.db.patch(row._id, { due_at: now + HOLD_WHILE_ACTIVE_MS, updated_at: now });
      await ctx.scheduler.runAfter(HOLD_WHILE_ACTIVE_MS, internal.channels.textRail.flush, { message_id: messageId });
      return "held";
    }
    body = `${sessionLabel(conv)} needs you: ${ask}`;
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
  if (ask !== null) await ctx.db.patch(row.conversation_id, { texted_ask: ask });
  await ctx.db.patch(row._id, { status: "sending", body, handle: link.handle, linq_chat_id: link.linq_chat_id, phone_link_id: link._id, updated_at: now });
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

// ── Agents text people ──────────────────────────────────────────────────────

export const TEXT_ME_MAX_CHARS = 1_200;

export type TextMeResult = { ok: true; message_id: Id<"channel_messages">; to: string } | { ok: false; error: string };

/** Agent texts one person may get in an hour, from all agents together. */
export const TEXT_ME_PER_HOUR = 20;
/** Of those, how many one teammate's agents may send them. */
export const TEXT_TEAMMATE_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;

type Recipient = { userId: Id<"users">; handle?: string; name?: string };

/**
 * Who `to` names, from the sender's side: "me" is the sender, "@handle" a
 * person on a team the sender belongs to, matched the way chat matches
 * (login or email, never a display name).
 */
export async function resolveTextRecipient(ctx: { db: any }, senderId: Id<"users">, to: string): Promise<Recipient | { error: string }> {
  const raw = to.trim().replace(/^@/, "");
  if (!raw || raw.toLowerCase() === "me") return { userId: senderId };
  const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", senderId)).collect();
  for (const m of memberships) {
    const match = matchHandle(await teamRoster(ctx, m.team_id), raw);
    if (match) return { userId: match._id, handle: memberHandle(match) || raw, name: match.name };
  }
  return { error: `No one called @${raw} on your teams. \`cast teams members\` lists the handles` };
}

/**
 * A text to one person's paired phone: the sender's own (`cast text me`) or a
 * teammate's (`cast text @handle`), and only to someone who paired and, for a
 * teammate, lets teammates' agents text them. Long texts are refused rather
 * than clipped, so the agent decides what to cut. Their reply comes back to
 * the session that sent it (linqInbound, replyTarget).
 */
export async function textPersonCore(
  ctx: any,
  senderId: Id<"users">,
  args: { to?: string; body: string; conversation_id?: Id<"conversations"> },
): Promise<TextMeResult> {
  const body = args.body.trim();
  if (!body) return { ok: false, error: "Nothing to send" };
  if (body.length > TEXT_ME_MAX_CHARS) return { ok: false, error: `A text can be at most ${TEXT_ME_MAX_CHARS} characters; put the rest in the session and text a pointer` };
  const who = await resolveTextRecipient(ctx, senderId, args.to ?? "me");
  if ("error" in who) return { ok: false, error: who.error };
  const toSelf = String(who.userId) === String(senderId);
  const them = toSelf ? "Your person" : `@${who.handle}`;
  const link = await textablePhoneLink(ctx, who.userId);
  if (!link) {
    const any = await ctx.db.query("phone_links").withIndex("by_user", (q: any) => q.eq("user_id", who.userId)).first();
    if (any?.opted_out_at) return { ok: false, error: `${them} texted STOP; codecast does not text them until they text START` };
    return { ok: false, error: toSelf ? "Your person has not paired a phone. They pair one in codecast under Settings > Text messages" : `${them} has not paired a phone with codecast, so they can't get texts` };
  }
  if (!toSelf && link.text_from_team === false) return { ok: false, error: `${them} turned off texts from teammates' agents; reach them with \`cast chat dm @${who.handle}\`` };
  // Every person shares codecast's one line and its daily volume, so a looping
  // agent may not spend it: a person gets at most this many agent texts an
  // hour, and one teammate's agents a smaller share of them.
  const windows = [{ key: `text-me:user:${who.userId}`, cap: TEXT_ME_PER_HOUR }];
  if (!toSelf) windows.unshift({ key: `text-team:${senderId}:${who.userId}`, cap: TEXT_TEAMMATE_PER_HOUR });
  for (const w of windows) {
    const spent = await bumpWindow(ctx.db, w.key, w.cap, HOUR_MS);
    if (!spent.ok) {
      const minutes = Math.max(1, Math.ceil((spent.retry_after_ms ?? HOUR_MS) / 60_000));
      return { ok: false, error: `${them} has had ${w.cap} texts from ${toSelf || w.cap === TEXT_ME_PER_HOUR ? "agents" : "your agents"} this hour; try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or leave it in the session` };
    }
  }
  const sender = toSelf ? null : await ctx.db.get(senderId);
  const conv = args.conversation_id ? await ctx.db.get(args.conversation_id) : null;
  const id = await sendTextNow(ctx, {
    kind: "text",
    body: agentTextBody({ body, toSelf, senderName: sender?.name, session: conv ? sessionLabel(conv) : undefined }),
    handle: link.handle,
    user_id: who.userId,
    from_user_id: senderId,
    phone_link_id: link._id,
    linq_chat_id: link.linq_chat_id,
    ...(args.conversation_id ? { conversation_id: args.conversation_id } : {}),
  });
  return { ok: true, message_id: id, to: toSelf ? "me" : `@${who.handle}` };
}

/** Kept for callers that name no recipient: the sender's own phone. */
export async function textMeCore(ctx: any, userId: Id<"users">, args: { body: string; conversation_id?: Id<"conversations"> }): Promise<TextMeResult> {
  return textPersonCore(ctx, userId, { ...args, to: "me" });
}

export const textMe = internalMutation({
  args: { user_id: v.id("users"), body: v.string(), conversation_id: v.optional(v.id("conversations")) },
  handler: async (ctx, args): Promise<TextMeResult> => textMeCore(ctx, args.user_id, args),
});

/** The caller's own session, when it names one: replies to the text come back into it. */
async function senderSession(ctx: any, userId: Id<"users">, sessionId?: string): Promise<Id<"conversations"> | undefined> {
  if (!sessionId) return undefined;
  const conv = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId)).first();
  return conv && String(conv.user_id) === String(userId) ? conv._id : undefined;
}

/** `cast text <me|@handle> "<msg>"` (POST /cli/text/send). */
export const textFromCli = mutation({
  args: { api_token: v.string(), to: v.optional(v.string()), body: v.string(), session_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<TextMeResult> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { ok: false, error: "Unauthorized" };
    return textPersonCore(ctx, auth.userId, { to: args.to, body: args.body, conversation_id: await senderSession(ctx, auth.userId, args.session_id) });
  },
});

/** POST /cli/text/me, from CLIs released before `cast text @handle`: an alias of textFromCli to the caller. Delete it with ct-113173, after the next CLI release. */
export const textMeFromCli = mutation({
  args: { api_token: v.string(), body: v.string(), session_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<TextMeResult> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { ok: false, error: "Unauthorized" };
    return textMeCore(ctx, auth.userId, { body: args.body, conversation_id: await senderSession(ctx, auth.userId, args.session_id) });
  },
});
