import { v } from "convex/values";

// The recovery decision most recently taken or proposed, so the park card
// and the notification can EXPLAIN what happened instead of the account
// silently changing. Written by autoSwitchCheck on every switch, proposal
// (ask-first mode) and exhaustion, and on every Claude continue.
// `target_percent` is the chosen account's standing (usageStanding.percent);
// absent means stale/unknown, the same "no confident number" the meters show.
export const recoveryDecisionValidator = v.object({
  kind: v.union(
    v.literal("switch"),
    v.literal("propose"),
    v.literal("continue"),
    v.literal("exhausted"),
  ),
  at: v.number(),
  target_email: v.optional(v.string()),
  target_name: v.optional(v.string()),
  target_percent: v.optional(v.number()),
  from_email: v.optional(v.string()),
  parked_count: v.optional(v.number()),
  // The window whose limit pegged on the account being left, e.g.
  // "Fable (7d)" — what the human sees on the meter that closed.
  pegged_window: v.optional(v.string()),
});
