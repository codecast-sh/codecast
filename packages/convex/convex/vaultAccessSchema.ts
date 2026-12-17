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
    // Exactly one of the two (lib/secretAccess.ts accessForWrite).
    to: v.object({ group: v.optional(v.id("team_groups")), user: v.optional(v.id("users")) }),
    role: grantRole,
    by: v.id("users"),
    at: v.number(),
  })),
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

  // A person other than its runner who put input into a session (a send, a
  // chat mention, an answer, a task), once per session and person, kept for
  // the life of the session. An agent's read of a restricted secret from a
  // session holding input from someone without use on it needs a person's
  // approval (lib/secretReadGate.ts).
  session_outside_input: defineTable({
    conversation_id: v.id("conversations"),
    // The person, or for a link, the runner of the session that sent it (counted only when not the reader).
    user_id: v.id("users"),
    // A send from another session: what that session holds counts here too, followed at read time.
    from_conversation: v.optional(v.id("conversations")),
    at: v.number(),
  }).index("by_conversation_user", ["conversation_id", "user_id"]),

  // Someone without use asked for a restricted secret (`cast vault request` on
  // a locked name, or Ask for access on the web). With a session, its
  // decision is filed on that session and addressed to the secret's managers;
  // answering it is gated in lib/secretAccessAsks.ts. A declined ask stays
  // for a day so the same person's agents do not ask again at once.
  secret_access_asks: defineTable({
    secret_id: v.id("secrets"),
    workspace: v.string(),
    user_id: v.id("users"),
    why: v.string(),
    at: v.number(),
    // The session the decision sits on, and every other session of the asker's that asked since: a give covers them all.
    conversation_id: v.optional(v.id("conversations")),
    also_from: v.optional(v.array(v.id("conversations"))),
    decision_id: v.optional(v.id("session_decisions")),
    declined_at: v.optional(v.number()),
  })
    .index("by_secret_user", ["secret_id", "user_id"])
    .index("by_decision", ["decision_id"]),
};
