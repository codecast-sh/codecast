import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Folders and the workspaces sessions in them belong to: the mapping rules
 * that share a folder's sessions with a team (privacy.ts matchDirectoryMapping),
 * and the conversation fields a folder move keeps (folderMove.ts, ct-103570).
 */
export const folderTables = {
  directory_team_mappings: defineTable({
    user_id: v.id("users"),
    path_prefix: v.string(),
    // The team a share rule sends sessions to. Absent on a "never share"
    // rule, which has no team: it exists to keep its folder out of every
    // share, the repository rule included (privacy.ts matchDirectoryMapping).
    team_id: v.optional(v.id("teams")),
    auto_share: v.boolean(),
    // A lock the owner wrote by hand: sessions in this folder are never
    // shared by any rule. Beats a repository rule from another checkout.
    private: v.optional(v.boolean()),
    // Sessions started before this instant stay private. Absent means every
    // session in the directory is shared, past included. A new mapping is
    // stamped with its creation time unless the member includes the past.
    share_since: v.optional(v.number()),
    // The repository the mapped checkout is a clone of (repositoryKeyOfRemote),
    // stamped from the sessions recorded there. Sessions in any other clone
    // or linked worktree of it resolve to this mapping when no path rule
    // covers them (privacy.ts matchDirectoryMapping).
    repository: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_team", ["user_id", "team_id"])
    .index("by_team_id", ["team_id"]),
};

/** Spread into the conversations table (schema.ts). */
export const folderMoveFields = {
  // The one notice that told the session's agent its work sits in a repo
  // another workspace owns (folderMove.reportFolderDrift). Set once, ever.
  folder_nudge: v.optional(v.object({ dir: v.string(), at: v.number() })),
  // A folder move waiting on, or offered back by, its card (folderMove.ts):
  // "narrow" moved already and its card offers the move back with the exact
  // old visibility; "widen" moved nothing and its card asks first. Cleared
  // when the card is answered or dismissed.
  folder_move: v.optional(v.object({
    card_id: v.id("session_decisions"),
    kind: v.union(v.literal("narrow"), v.literal("widen")),
    from_dir: v.string(),
    from_git_root: v.optional(v.string()),
    from_git_remote_url: v.optional(v.string()),
    from_visibility: v.object({
      team_id: v.optional(v.id("teams")),
      is_private: v.optional(v.boolean()),
      auto_shared: v.optional(v.boolean()),
      team_visibility: v.optional(v.union(v.literal("summary"), v.literal("full"), v.literal("private"))),
    }),
    to_dir: v.string(),
    to_git_root: v.optional(v.string()),
    to_git_remote_url: v.optional(v.string()),
    to_team_id: v.optional(v.id("teams")),
    at: v.number(),
  })),
};
