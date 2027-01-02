// Issue sync tables and validators. docs/architecture/issue-sync.md S1.
//
// A task's provider twin lives ON the task row (`tasks.external`) so it rides
// the sync log and reaches every surface with the task. The containers we
// import from (a Linear project or team, a GitHub repo) are rows here.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const issueProviderValidator = v.union(v.literal("linear"), v.literal("github"), v.literal("kaneo"));

/** S1.1 */
export const taskExternalValidator = v.object({
  provider: issueProviderValidator,
  id: v.string(),
  identifier: v.string(),
  url: v.string(),
  number: v.optional(v.number()),
  repo: v.optional(v.string()),
  team_key: v.optional(v.string()),
  team_id: v.optional(v.string()),
  project_id: v.optional(v.string()),
  /** The provider id of the issue's parent (Linear sub-issues), S2. */
  parent_issue_id: v.optional(v.string()),
  source_id: v.optional(v.id("issue_sync_sources")),
  remote_updated_at: v.number(),
  synced_at: v.number(),
  field_ts: v.optional(v.record(v.string(), v.number())),
  /** What the provider held per synced field at the last look (a provider with no update time). */
  seen: v.optional(v.record(v.string(), v.string())),
  /** Reads that changed each field's `seen`: a push is recorded only past no read since it began. */
  read_n: v.optional(v.record(v.string(), v.number())),
  /** The push running on this task: the time it began, the fields it writes, and the fields pushes that found it running want sent next (lib/pushLease). */
  push_lease: v.optional(v.number()),
  /** The task is no longer in the provider project we hold it under (deleted or moved out): nothing is pushed to it. */
  gone: v.optional(v.boolean()),
  push_fields: v.optional(v.array(v.string())),
  push_queued: v.optional(v.array(v.string())),
  /** Synced fields edited while the task was outside its issue's workspace: not sent, and not overwritten, until it is back (issue-sync.md S5). Names only. */
  held_fields: v.optional(v.array(v.string())),
  assignee_label: v.optional(v.string()),
  state_name: v.optional(v.string()),
  last_error: v.optional(v.string()),
});

/** S1.2 */
export const taskCommentExternalValidator = v.object({
  provider: issueProviderValidator,
  id: v.string(),
  url: v.optional(v.string()),
  author: v.optional(v.string()),
  // What the tracker said about who wrote it (lib/taskWakeAuthor): its account id, whether it is a bot or an
  // integration (false: a person; absent: it did not say), and the author's role where it names one.
  author_id: v.optional(v.string()),
  author_bot: v.optional(v.boolean()),
  author_role: v.optional(v.string()),
  // When the provider last changed the text we hold, so an older edit that comes late does not replace it.
  updated_at: v.optional(v.number()),
});

/** One field value of a synced task (shared/contracts/trackerFields). Its `type` says which of the rest is set. */
export const trackerFieldValueValidator = v.object({
  key: v.string(),
  type: v.string(),
  text: v.optional(v.string()),
  number: v.optional(v.number()),
  date: v.optional(v.string()),
  url: v.optional(v.string()),
});

export const issueSyncSourceKindValidator = v.union(
  v.literal("linear_project"),
  v.literal("linear_team"),
  v.literal("github_repo"),
  v.literal("kaneo_project"),
);

export const issueSyncTables = {
  /** S1.3: one imported container -> one codecast project. */
  issue_sync_sources: defineTable({
    provider: issueProviderValidator,
    kind: issueSyncSourceKindValidator,
    external_id: v.string(),
    external_key: v.optional(v.string()),
    name: v.string(),
    url: v.optional(v.string()),
    project_id: v.id("projects"),
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    status: v.union(v.literal("active"), v.literal("paused"), v.literal("error")),
    last_synced_at: v.optional(v.number()),
    /** Pulls completed, counted by markSourceSynced: the step a provider that reads part of the source each time rotates by. */
    comment_round: v.optional(v.number()),
    /** The version of the field set (lib/trackerFields FIELDS_VERSION) an import or the one read for old tasks has filled: an older one is read once more. */
    fields_read: v.optional(v.number()),
    /** The last sign of life of that one read while it runs: no second one starts beside it, until it is silent too long (lib/trackerFields READ_LEASE_MS). */
    fields_reading_at: v.optional(v.number()),
    last_webhook_at: v.optional(v.number()),
    last_error: v.optional(v.string()),
    delegate_label: v.optional(v.string()),
    delegate_assignee: v.optional(v.string()),
    /** A provider whose webhooks are signed per source (Kaneo): the signing secret, encrypted. Never sent to a client. */
    webhook_secret_enc: v.optional(v.string()),
    /** When and by whom the webhook's secret was last made, for tracing a webhook that stopped working. */
    webhook_set_at: v.optional(v.number()),
    webhook_set_by: v.optional(v.id("users")),
    auto_spawn: v.boolean(),
    spawn_isolated: v.optional(v.boolean()),
    spawn_device: v.optional(v.string()),
    spawn_definition: v.optional(v.string()),
    push_new_tasks: v.boolean(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_project", ["project_id"])
    .index("by_provider_external", ["provider", "external_id"])
    .index("by_workspace", ["workspace"])
    .index("by_team_id", ["team_id"])
    .index("by_status", ["status"]),

  /**
   * S14: the fields a synced task's tracker has that a task does not, one row per task. Kept off `tasks`
   * so a list row stays light; read through the task's own access rule and deleted with the task.
   */
  task_tracker_fields: defineTable({
    task_id: v.id("tasks"),
    fields: v.array(trackerFieldValueValidator),
    /** The provider's time of the newest read this row holds (a provider with no update time: the time of the read). */
    remote_updated_at: v.number(),
  })
    .index("by_task_id", ["task_id"]),

  /** S1.4: inbound dedupe + audit, mirrors github_webhook_events. */
  linear_webhook_events: defineTable({
    delivery_id: v.string(),
    event_type: v.string(),
    action: v.optional(v.string()),
    payload: v.string(),
    processed: v.boolean(),
    created_at: v.number(),
  })
    .index("by_delivery_id", ["delivery_id"]),

  /**
   * What Kaneo deliveries of one task did in the last few seconds: a burst of
   * them is one read and one more after it (kaneoWebhooks.claimDelivery). A row
   * past its window means nothing and is deleted (pruneDeliveries).
   */
  kaneo_deliveries: defineTable({
    source_id: v.id("issue_sync_sources"),
    /** The kind of delivery (edit or comment) and the Kaneo task id. */
    key: v.string(),
    at: v.number(),
    /** A read at the end of the window is already scheduled. */
    trailing: v.boolean(),
  })
    .index("by_source_key", ["source_id", "key"])
    .index("by_at", ["at"]),
};
