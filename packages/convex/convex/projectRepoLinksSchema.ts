import { defineTable } from "convex/server";
import { v } from "convex/values";

// A person's opt-in link from a project to a repo (session-projects.md SP7):
// "this project is this repo". A repo is named by its normalized remote
// (repo_key, shared/contracts/gitRemote), a folder with no remote by its path
// on one machine. At most one link per person and target, so one repo lands
// in one of their projects. Read by its owner alone; it never changes
// where a teammate's session goes.
export const projectRepoLinkTables = {
  project_repo_links: defineTable({
    user_id: v.id("users"),
    project_id: v.id("projects"),
    repo_key: v.optional(v.string()),
    device_id: v.optional(v.string()),
    folder_path: v.optional(v.string()),
    // The latest one-time move of earlier sessions, while it can be undone:
    // the marker those sessions carry (project_via_link) and how many moved.
    move_mark: v.optional(v.string()),
    moved_count: v.optional(v.number()),
    // A scheduled run over the person's sessions in this target ("moving" or
    // "undoing", projects.repoLinkPage), one page per scheduled mutation, and
    // when its last page ran. A link in a run, or holding a move that can be
    // undone, can be neither unlinked nor handed to another project.
    move_run: v.optional(v.string()),
    run_at: v.optional(v.number()),
    // The count behind the move's review, a run of the same pages that only
    // reads: `nonce` is the client's own, so it can tell this count from an
    // older one; `done` is false while pages are still counting; `capped` says
    // the count stopped at its cap
    // (COUNT_CAP in lib/repoLinkScan, shown as "N+").
    preview: v.optional(v.object({ nonce: v.string(), count: v.number(), done: v.boolean(), capped: v.boolean() })),
    updated_at: v.number(),
  })
    .index("by_user_repo", ["user_id", "repo_key"])
    .index("by_user_folder", ["user_id", "device_id", "folder_path"])
    .index("by_user_project", ["user_id", "project_id"]),
};
