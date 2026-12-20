import { defineTable } from "convex/server";
import { v } from "convex/values";

/** Accepted Expo push tickets waiting for their receipt (pushReceipts.ts). */
export const pushReceiptTables = {
  push_tickets: defineTable({
    ticket_id: v.string(),
    push_token: v.string(),
    user_id: v.optional(v.id("users")),
    sent_at: v.number(),
  }).index("by_sent_at", ["sent_at"]),
  // Tickets issued for codecast.sh's own Expo project on behalf of one relay
  // account. Receipts may ask only about the caller's own unexpired tickets.
  push_relay_tickets: defineTable({
    ticket_id: v.string(),
    owner_id: v.id("users"),
    sent_at: v.number(),
  })
    .index("by_ticket_id", ["ticket_id"])
    .index("by_sent_at", ["sent_at"]),
  // One accepted relay call per Live Activity send. The raw activity token
  // never crosses into this table; its hash is enough to trace abuse.
  live_activity_relay_sends: defineTable({
    owner_id: v.id("users"),
    token_hash: v.string(),
    event: v.union(v.literal("start"), v.literal("update"), v.literal("end")),
    apns_status: v.number(),
    apns_id: v.optional(v.string()),
    sent_at: v.number(),
  }).index("by_sent_at", ["sent_at"]),
};
