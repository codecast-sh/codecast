// Issue sync tables and validators. docs/architecture/issue-sync.md S1.
//
// A task's provider twin lives ON the task row (`tasks.external`) so it rides
// the sync log and reaches every surface with the task. The containers we
// import from (a Linear project or team, a GitHub repo) are rows here.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const issueProviderValidator = v.union(v.literal("linear"), v.literal("github"), v.literal("kaneo"), v.literal("jira"));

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
  /** What the provider held per synced field at the last look (Kaneo: a Jira task's is in `issue_sync_digests`). */
  seen: v.optional(v.record(v.string(), v.string())),
  /** Reads that changed each field's `seen`: a push is recorded only past no read since it began. */
  read_n: v.optional(v.record(v.string(), v.number())),
  /** The push running on this task: the time it began, the fields it writes, and the fields pushes that found it running want sent next (lib/pushLease). */
  push_lease: v.optional(v.number()),
  /** The task is no longer in the provider project we hold it under (deleted or moved out): nothing is pushed to it. */
  gone: v.optional(v.boolean()),
  /** Jira: the read that marked the task gone dropped it, so the read that finds the issue back in the project undoes that drop and no other. */
  gone_dropped: v.optional(v.boolean()),
  /** The issue sits under a Jira security level: its content was taken out and nothing syncs until the level is lifted (lib/issueRestricted). */
  restricted: v.optional(v.boolean()),
  /** The time of the read that found it so (the issue's `updated`): a read fetched before it, or at it, is skipped. */
  restricted_at: v.optional(v.number()),
  /** How many times a level took the task out: a push, a retry, a late stamp or a comment carries the number it began with, and one that finds another sends and records nothing. */
  level_n: v.optional(v.number()),
  /** The time of the read that lifted the level: a restricted read of the same time or before cannot take it back. */
  lifted_at: v.optional(v.number()),
  /** The time of the newest read of the issue that found no level: a restricted read older than it is old news, and one of the same time or later takes the task out. */
  clear_at: v.optional(v.number()),
  /** When a level took the task out (our clock) and the names of the fields that waited to be sent: the lift's read says in the history which edits of a person's it replaced. */
  dropped: v.optional(v.object({ at: v.number(), fields: v.array(v.string()) })),
  /** The fields edited here that Jira has not accepted: one enters when its push is scheduled and leaves when a push of it is accepted or a read takes Jira's value over it. A level names them in `dropped`. */
  unconfirmed: v.optional(v.array(v.string())),
  push_fields: v.optional(v.array(v.string())),
  push_queued: v.optional(v.array(v.string())),
  /** Synced fields edited while the task was outside its issue's workspace: not sent, and not overwritten, until the task is back (issue-sync.md S5). Names only. */
  held_fields: v.optional(v.array(v.string())),
  assignee_label: v.optional(v.string()),
  state_name: v.optional(v.string()),
  last_error: v.optional(v.string()),
});

/** S1.2 */
export const taskCommentExternalValidator = v.object({
  provider: issueProviderValidator,
  /** The provider's id of the comment. Absent on a Jira comment that was never sent (`not_sent`). */
  id: v.optional(v.string()),
  url: v.optional(v.string()),
  author: v.optional(v.string()),
  /** A Jira comment written while the task was restricted or filed elsewhere: it stays here, for good, and the thread says so (issue-sync.md S15). */
  not_sent: v.optional(v.boolean()),
  /** With `not_sent`, why: the issue is under a security level, the task is filed outside the workspace of its project, its project no longer syncs, or Jira did not take the post. */
  not_sent_why: v.optional(v.union(v.literal("restricted"), v.literal("elsewhere"), v.literal("unsynced"), v.literal("failed"))),
  /** With `not_sent`: the post may have landed (a timeout, a 5xx, a lost connection), so the comment Jira delivers with the same words in the next minutes is this one. Never set for a refusal or a comment never posted. */
  answer_lost: v.optional(v.boolean()),
  /** Posted from here: a provider that reads it back as restricted (Jira's internal comments) must not take it away again. */
  ours: v.optional(v.boolean()),
  /** When the provider last changed the text we hold, so an older edit that comes late does not replace it. */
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
  v.literal("jira_project"),
);

export const issueSyncTables = {
  /**
   * What Jira said and what we said to it, as digests, one row a Jira task (lib/issueDigests). A short title can be guessed from its hash, so none of it rides on the task record:
   * no query, route or export returns this table, and its rows go with the task only (a source removed leaves them).
   * `seen`: what Jira held per field at the last look. `sent`: the digests of writes that never got an answer, oldest first. `from_jira`: per field, what the last read wrote, and the
   * lists of every text it ever wrote. `wrote_ever`: the texts we wrote, newest last. `pushed_over`: per field a push changed, when it ended and the digest of the value it replaced.
   */
  issue_sync_digests: defineTable({
    task_id: v.id("tasks"),
    seen: v.optional(v.record(v.string(), v.string())),
    sent: v.optional(v.record(v.string(), v.array(v.string()))),
    from_jira: v.optional(v.record(v.string(), v.string())),
    wrote_ever: v.optional(v.record(v.string(), v.string())),
    pushed_over: v.optional(v.record(v.string(), v.object({ at: v.number(), was: v.string() }))),
  }).index("by_task_id", ["task_id"]),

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
    /** The import that waits out a rate limit, the one chain a source has: its name and when it goes on. A run that is not this chain stops, and nothing else starts a pull while it waits. */
    import_wait: v.optional(v.object({ chain: v.string(), until: v.number() })),
    /** Jira: the creation time of the last held task a pull asked about, when the source holds more than one pull asks about. */
    held_after: v.optional(v.number()),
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
