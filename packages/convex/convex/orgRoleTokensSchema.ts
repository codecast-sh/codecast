// A role's tokens today, one row per conversation that works for it
// (lib/orgCaps roleTokensToday): each session's transcript writes only its
// own row, so they never conflict with a spawn reading the role.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const orgRoleTokenTables = {
  org_role_tokens: defineTable({
    role_id: v.id("org_roles"),
    conversation_id: v.id("conversations"),
    day: v.string(),
    tokens: v.number(),
  })
    .index("by_conversation_day", ["conversation_id", "day"])
    .index("by_role_day", ["role_id", "day"]),
  // One row per hand a role started (lib/roleStart.recordHandStart), insert-only:
  // concurrent spawns under one role each add their own row instead of
  // rewriting the role's counter, so a burst of spawns never conflicts on it.
  // Today's count is read only where a cap or a surface needs it
  // (lib/orgCaps roleHandsToday).
  org_role_hands: defineTable({
    role_id: v.id("org_roles"),
    conversation_id: v.id("conversations"),
    day: v.string(),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_role_day", ["role_id", "day"]),
};
