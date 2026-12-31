// A code change as an object of its own, chg-N (docs/architecture/changes.md CH6, CH16): identity, links and the two
// ends of its life. Its stage, words and cost are read from its runs, pull request and deploys, never stored here.
// `changes*` belongs to the daily edition, so the tables and modules of this object say `codeChange`.

import { defineTable } from "convex/server";
import { v } from "convex/values";

/** Where a title or a summary came from, strongest first (CH6): a stronger source replaces a weaker one. */
export const changeTextSourceValidator = v.union(
  v.literal("person"), v.literal("writer"), v.literal("pull_request"), v.literal("task"), v.literal("files"), v.literal("branch"),
);
/** What the change was made from (CH7): which key finds it again. */
export const changeSourceValidator = v.union(v.literal("session"), v.literal("branch"), v.literal("pr"), v.literal("checkout"), v.literal("named"));
/** The sessions that wrote it, with the files each says it wrote. */
export const changeWriterValidator = v.object({ session: v.string(), paths: v.array(v.string()), commit_subject: v.optional(v.string()) });
/** What finds a change or makes one (lib/codeChangeWrite ResolveChangeArgs), as a start and `cast change` say it. */
export const resolveChangeArgs = {
  change: v.optional(v.string()), repository: v.optional(v.string()), branch: v.optional(v.string()), default_branch: v.optional(v.string()), head_sha: v.optional(v.string()), pr_number: v.optional(v.number()), source: changeSourceValidator, checkout_key: v.optional(v.string()),
  conversation_id: v.optional(v.string()), asked_by: v.optional(v.string()), task_id: v.optional(v.string()), task_named: v.optional(v.boolean()), title: v.optional(v.string()), summary: v.optional(v.string()),
  project_path: v.optional(v.string()), writers: v.optional(v.array(changeWriterValidator)),
};
export const changeNoteKindValidator = v.union(v.literal("review"), v.literal("blocker"), v.literal("progress"), v.literal("note"));

export const codeChangeTables = {
  code_changes: defineTable({
    short_id: v.string(), // chg-N
    user_id: v.id("users"),
    // ACCESS (CH14): set when it is made, and never moved.
    workspace: v.string(),
    // ROUTING only.
    team_id: v.optional(v.id("teams")),
    title: v.string(),
    title_source: changeTextSourceValidator,
    summary: v.optional(v.string()),
    summary_source: v.optional(changeTextSourceValidator),
    source: changeSourceValidator,
    // owner/name through normalizeRepository. Its branch, `owner:branch` for a fork's, is written once and stays its own
    // in every workspace until it lands (lib/changeGate holderOf).
    repository: v.optional(v.string()),
    branch: v.optional(v.string()),
    branch_at: v.optional(v.number()), // when it took the branch, where that was after it was made
    worktree: v.optional(v.string()),
    // A shared checkout's pass: `<device_id>:<checkout path>`. Its readers see it; a public share never does (CH14).
    checkout_key: v.optional(v.string()),
    // The one session that hears about stops, and the session that asked. Every session that wrote it is in code_change_writers.
    writer_conversation_id: v.optional(v.id("conversations")),
    asked_by_conversation_id: v.optional(v.id("conversations")),
    task_id: v.optional(v.id("tasks")),
    pr_number: v.optional(v.number()), // in `repository`, from the pull request on its branch
    // The one run that ships it now: written in the write that makes the run. Any other run of it is over.
    current_run: v.optional(v.id("workflow_runs")),
    // As last frozen, and its branch's head as last pushed (lib/codeChangeLanded recordBranchHead).
    base_sha: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    head_at: v.optional(v.number()), // when that push was made, so one heard late does not move the head back
    // What was seen on the default branch: written only by lib/codeChangeLanded recordChangeLanded.
    landed_at: v.optional(v.number()),
    landed_sha: v.optional(v.string()),
    landed_base_sha: v.optional(v.string()),
    landed_shas: v.optional(v.array(v.string())), // in order, at most 50
    // A person's Drop.
    closed_at: v.optional(v.number()),
    closed_by: v.optional(v.id("users")),
    closed_note: v.optional(v.string()),
    // Written only by lib/changeReverts readReverted.
    reverted_at: v.optional(v.number()),
    reverted_sha: v.optional(v.string()), // the reverting commit
    // The first run, commit or pull request attached. Without it nothing holds its branch or its task (CH7).
    started_at: v.optional(v.number()),
    share_token: v.optional(v.string()),
    // The title and summary its link shows, as they were when a person last confirmed them (CH14).
    shared_words: v.optional(v.object({ title: v.string(), summary: v.union(v.string(), v.null()) })),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_short_id", ["short_id"])
    .index("by_workspace_updated", ["workspace", "updated_at"])
    // Shipped: a landed_at, newest first. Not landed: open with no closed_at, dropped by when.
    .index("by_workspace_landed", ["workspace", "landed_at", "closed_at"])
    .index("by_task", ["task_id"])
    // A branch and a pull request are one change's across every workspace, so neither names one.
    .index("by_repository_branch", ["repository", "branch"])
    .index("by_repository_pr", ["repository", "pr_number"])
    .index("by_repository_landed", ["repository", "landed_sha"])
    .index("by_workspace_checkout", ["workspace", "checkout_key"])
    .index("by_writer", ["writer_conversation_id"])
    .index("by_share_token", ["share_token"]),

  /** Which commits a commit on a default branch reverts. Whether a change is off main is worked out from these, whatever order they were heard in (lib/changeReverts). */
  commit_reverts: defineTable({
    repository: v.string(),
    sha: v.string(), // the reverting commit
    reverts: v.string(),
    team_id: v.optional(v.id("teams")), // whose GitHub told of it
    at: v.number(),
  })
    .index("by_repository_reverts", ["repository", "reverts"])
    .index("by_repository_sha", ["repository", "sha"])
    .index("by_team", ["team_id"]),

  /** One row per session that wrote part of a change: its files, and the subject of its commit. */
  code_change_writers: defineTable({
    change_id: v.id("code_changes"),
    conversation_id: v.id("conversations"),
    workspace: v.string(), // the change's key
    paths: v.array(v.string()), // at most 200
    path_count: v.number(),
    commit_subject: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_change", ["change_id"])
    .index("by_conversation", ["conversation_id", "created_at"]),

  /** What a run, a session or a person said on a change. */
  change_notes: defineTable({
    change_id: v.id("code_changes"),
    workspace: v.string(), // the change's key
    run_id: v.optional(v.id("workflow_runs")),
    conversation_id: v.optional(v.id("conversations")), // the session that said it
    user_id: v.id("users"),
    kind: changeNoteKindValidator,
    text: v.string(),
    created_at: v.number(),
  }).index("by_change", ["change_id", "created_at"]),
};
