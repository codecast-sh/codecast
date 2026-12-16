import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Vault access (vault.md, Access): a team's groups, and the teammates who put
 * input into a session. A secret's own access list lives on the secret
 * (lib/secretFields.ts `access`).
 */

const grantRole = v.union(v.literal("use"), v.literal("manage"));

/** A secret's access, stored on the row; absent means everyone in the team manages it (shared/contracts/secretAccess.ts). */
export const secretAccessValidator = v.object({
  team: v.union(v.literal("manage"), v.literal("use"), v.literal("none")),
  grants: v.array(v.object({
    to: v.union(v.object({ group: v.id("team_groups") }), v.object({ user: v.id("users") })),
    role: grantRole,
    by: v.id("users"),
    at: v.number(),
  })),
  restricted_at: v.optional(v.number()),
});

export const vaultAccessTables = {
  // A named set of a team's members that a secret's access can name. Flat:
  // a group holds people, never other groups. Admins edit; every member reads.
  team_groups: defineTable({
    team_id: v.id("teams"),
    name: v.string(),
    created_by: v.id("users"),
    created_at: v.number(),
  })
    .index("by_team", ["team_id"])
    .index("by_team_name", ["team_id", "name"]),

  // One row per person in a group. Leaving the team removes a person's rows
  // (lib/teamMembershipEnd.ts).
  team_group_members: defineTable({
    group_id: v.id("team_groups"),
    team_id: v.id("teams"),
    user_id: v.id("users"),
    added_by: v.id("users"),
    added_at: v.number(),
  })
    .index("by_group", ["group_id"])
    .index("by_group_user", ["group_id", "user_id"])
    .index("by_team_user", ["team_id", "user_id"]),

  // A teammate who put input into a session (a send, a chat mention, an
  // answer, a task, an edit of a trigger bound to it). Kept for the life of
  // the session: an agent's read of a restricted secret from a session holding
  // input from someone without use on it needs a person's approval
  // (lib/secretAccess.ts outsideInputGate). One row per session and teammate.
  session_outside_input: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    via: v.union(v.literal("message"), v.literal("trigger")),
    at: v.number(),
  }).index("by_conversation_user", ["conversation_id", "user_id"]),
};
