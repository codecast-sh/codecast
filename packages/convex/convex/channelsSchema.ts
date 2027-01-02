// Tables for codecast's own iMessage number (Linq): the person's paired phone,
// every text in and out of the line, and the line itself as a config row
// (docs/proposals/personal-integrations.md section 1).

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const channelMessageKind = v.union(
  v.literal("text"), // a person's text in, or an agent's `cast text me` out
  v.literal("decision"), // a cast decide card, with numbered options
  v.literal("blocked"), // a session declared blocked
  v.literal("deploy_failed"), // a deploy the person started failed
  v.literal("pairing"), // the reply to a pairing code
  v.literal("compliance"), // STOP / START / HELP replies
  v.literal("stranger"), // the one reply a number with no pairing gets
  v.literal("refusal"), // why a text could not reach the person's agent
  v.literal("answer"), // the confirmation of a decision answered by text
  v.literal("pointer"), // a free-form text pointed at the app (the line's switch off)
);

export const channelMessageStatus = v.union(
  v.literal("received"), // inbound, recorded before anything else ran
  v.literal("delivered_to_anchor"), // inbound, queued into the personal anchor
  v.literal("delivered_to_session"), // inbound, a reply queued into the session whose text it answers
  v.literal("refused"), // inbound, the anchor is missing or not private
  v.literal("answered"), // inbound, a numbered reply that answered a decision
  v.literal("ignored"), // inbound, nothing to do (opted out, group, our own echo)
  v.literal("queued"), // outbound, waiting on its hold (desktop active, a session mid-turn)
  v.literal("sending"), // outbound, handed to the adapter
  v.literal("held"), // outbound, the line is DELIVERY_LIMITED; released when it recovers
  v.literal("sent"),
  v.literal("delivered"),
  v.literal("read"),
  v.literal("failed"),
  v.literal("skipped"), // outbound, no longer worth sending (card answered, link opted out)
);

export const channelTables = {
  // A STOP belongs to the number even when no account holds it. Keep
  // only a digest, independent of user data, until the sender texts START.
  phone_opt_outs: defineTable({
    handle_hash: v.string(),
  }).index("by_hash", ["handle_hash"]),

  // A token has no phone number until its owner texts it to the line.
  phone_pair_tokens: defineTable({
    user_id: v.id("users"),
    token_hash: v.string(),
    expires_at: v.number(),
    // The code came from a phone that texted STOP. It gets no reply, so the screen says so.
    opted_out: v.optional(v.boolean()),
  })
    .index("by_hash", ["token_hash"])
    .index("by_user", ["user_id"]),

  // A verified phone belongs to one person until they unpair it.
  phone_links: defineTable({
    user_id: v.id("users"),
    handle: v.string(), // E.164
    // The Linq chat the person opened by texting in. Codecast never texts a
    // number first, so every outbound send goes into this chat.
    linq_chat_id: v.optional(v.string()),
    // SHA-256 of the 6-digit code the Phone screen shows, and when it lapses.
    pair_code_hash: v.optional(v.string()),
    pair_code_expires_at: v.optional(v.number()),
    verified_at: v.optional(v.number()),
    opted_out_at: v.optional(v.number()),
    // Which kinds text the person. Absent reads as the default: decisions and
    // blocked sessions on, failed deploys off.
    text_decisions: v.optional(v.boolean()),
    text_blocked: v.optional(v.boolean()),
    text_deploy_failed: v.optional(v.boolean()),
    // Whether teammates' agents may text this person (`cast text @handle`). Absent reads as on.
    text_from_team: v.optional(v.boolean()),
    // The last refusal texted back (no anchor, anchor not private), so the
    // person hears each reason once rather than on every text.
    last_refusal: v.optional(v.string()),
    // The day (UTC yyyy-mm-dd) the line's contact card was last shared into this chat.
    contact_card_shared_on: v.optional(v.string()),
    contact_card_chat_id: v.optional(v.string()),
    contact_card_started_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user", ["user_id"])
    .index("by_handle", ["handle"])
    .index("by_linq_chat", ["linq_chat_id"]),

  // Every text through the line, both ways. Inbound rows dedupe on Linq's
  // message id, so a webhook retry or a reconciler replay is a no-op.
  channel_messages: defineTable({
    direction: v.union(v.literal("inbound"), v.literal("outbound")),
    kind: channelMessageKind,
    status: channelMessageStatus,
    linq_message_id: v.optional(v.string()),
    linq_chat_id: v.optional(v.string()),
    handle: v.optional(v.string()), // the person's number, E.164
    user_id: v.optional(v.id("users")),
    // Outbound from an agent: the person whose agent sent it (the recipient's teammate, or themselves).
    from_user_id: v.optional(v.id("users")),
    phone_link_id: v.optional(v.id("phone_links")),
    // Inbound: the anchor or session it was queued into. Outbound: the session it is about, or that sent it.
    conversation_id: v.optional(v.id("conversations")),
    pending_message_id: v.optional(v.id("pending_messages")),
    body: v.string(),
    // The Linq message id this one replies to (threaded reply).
    reply_to: v.optional(v.string()),
    decision_id: v.optional(v.id("session_decisions")),
    deploy_id: v.optional(v.id("deploys")),
    // Outbound: not before this (the push-style hold), and whether it has had its one desk hold.
    due_at: v.optional(v.number()),
    deferred: v.optional(v.boolean()),
    error: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_linq_message_id", ["linq_message_id"])
    .index("by_user_created", ["user_id", "created_at"])
    .index("by_handle_kind", ["handle", "kind"])
    .index("by_decision", ["decision_id"])
    .index("by_status", ["status"]),

  // Codecast's line on Union's shared Linq account (sd-5120). A row, not an
  // env var, so a second line needs no deploy. Every send pins `from` to the
  // active row's number.
  linq_lines: defineTable({
    phone_number: v.string(), // E.164
    linq_id: v.optional(v.string()),
    // HEALTHY | WATCH | NEEDS_ATTENTION | DELIVERY_LIMITED, from phone_number.status_updated.
    reputation_state: v.string(),
    active: v.boolean(),
    // A free-form text reaches the personal anchor (sd-5122; absent or true).
    // False closes that path and points texts at the app.
    free_form_to_anchor: v.optional(v.boolean()),
    // Pace and the daily cap (Linq guidance: 7k a day per line).
    last_sent_at: v.optional(v.number()),
    sent_day: v.optional(v.string()),
    sent_today: v.optional(v.number()),
    // The reconciler's place: chats updated after this were not yet replayed,
    // and the newest message seen per chat.
    reconcile_since: v.optional(v.string()),
    reconcile_chat_cursors: v.optional(v.record(v.string(), v.string())),
    reconciled_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_active", ["active"]),
};
