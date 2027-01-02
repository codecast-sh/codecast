import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The workspace key a row held before it went back to its owner
 * (lib/accessKeys.ts strayWorkspaceKey), written in the same transaction as
 * the change (lib/access.ts rewriteWorkspaceKey). It is the owner's alone: no
 * function reads it, and it is in no sync registry, page or audit log.
 */
export const workspaceKeyTables = {
  replaced_workspace_keys: defineTable({
    user_id: v.id("users"), // the row's owner
    row_table: v.string(),
    row_id: v.string(),
    workspace: v.string(),
    replaced_at: v.number(),
  }).index("by_user", ["user_id"]),
};
