// The table behind a task's shepherd (docs/architecture/task-shepherd.md).
//
// One row per task: the session that hears what happens on it, who turned that on, and what waits to be said.
// Its own table, not fields on `tasks`: a task row rides every list and the sync log, and a shepherd's waits
// change with every comment on a busy issue.

import { defineTable } from "convex/server";
import { v } from "convex/values";

/** What a shepherd is woken for. Comments, a reopen, a new assignee, a changed title or description, the last blocker done. */
export const taskWakeReasonValidator = v.union(
  v.literal("comment"),
  v.literal("reopened"),
  v.literal("assigned"),
  v.literal("edited"),
  v.literal("unblocked"),
);

/**
 * One thing that waits to be told. A comment names its row, and the message reads the words from there. `at` is when it
 * reached us, never the tracker's own clock: a comment written before a message went out that arrives after it is
 * still news, and only our own clock can say which side of the message it fell on.
 */
export const taskWaitValidator = v.object({
  reason: taskWakeReasonValidator,
  at: v.number(),
  detail: v.optional(v.string()),
  comment_id: v.optional(v.id("task_comments")),
  /** The person pressed "Tell the session" for this comment: it is told whichever side of `told_at` it reached us on. Rows from before have none. */
  pressed: v.optional(v.boolean()),
});

/**
 * Something that may not wake the session and is no agent's, no bot's and no owner's word: a person the tracker did not
 * name enough (`unnamed`) or who has no role on the repository (`role`). It waits on the row for the next message, and
 * the person whose shepherd it is can send it now (taskShepherd.tell). `at` is when it reached us.
 */
export const taskKeptValidator = v.object({
  at: v.number(),
  why: v.union(v.literal("role"), v.literal("unnamed")),
  /** The tracker it came from, as the provider key ("github", "linear", "kaneo") or "codecast". */
  where: v.string(),
  /** Who the tracker said wrote it, when it said. */
  who: v.optional(v.string()),
  /** A change names its reason and detail, a comment its row. */
  reason: v.optional(taskWakeReasonValidator),
  detail: v.optional(v.string()),
  comment_id: v.optional(v.id("task_comments")),
});

/** Why a shepherd is off: a person turned it off, the task ended, the session or the access went. */
export const taskShepherdOffValidator = v.union(
  v.literal("person"),
  v.literal("done"),
  v.literal("dropped"),
  v.literal("killed"),
  v.literal("stopped"),
  v.literal("session"),
  v.literal("access"),
);

export const taskShepherdTables = {
  task_shepherds: defineTable({
    task_id: v.id("tasks"),
    /** The session that is woken. */
    conversation_id: v.id("conversations"),
    /** Who turned it on: the session's owner. Their access to the task is what keeps it on. */
    user_id: v.id("users"),
    enabled: v.boolean(),
    off_reason: v.optional(taskShepherdOffValidator),
    /** What waits to be told, oldest first. A comment's words are read from its row when the message is made. */
    waits: v.optional(v.array(taskWaitValidator)),
    /** Waits dropped from the list for room: their comments still reach the message, it reads them from the task. */
    waits_cut: v.optional(v.number()),
    /** The trigger that carried the last message, and when it went. Until a run claims it the message is unread. */
    trigger_id: v.optional(v.id("agent_tasks")),
    sent_at: v.optional(v.number()),
    /** What the last confirmed message covered: comments that reached us up to here (their `_creationTime`) were told. */
    told_at: v.optional(v.number()),
    last_wake_at: v.optional(v.number()),
    last_wake_reason: v.optional(taskWakeReasonValidator),
    wake_count: v.optional(v.number()),
    /** When this session's recent messages went out (the hourly limit counts the distinct times over its rows). */
    wake_stamps: v.optional(v.array(v.number())),
    /** The mark of the chain that will look at this session's waits (lib/taskShepherdWake). */
    chain_until: v.optional(v.number()),
    /** What was kept because it may not wake the session (see taskKeptValidator), oldest first, capped. */
    kept: v.optional(v.array(taskKeptValidator)),
    /** Comments whose kept entry went for room (the cap): never told without a press, so the message still leaves their words out. Newest last, capped. */
    kept_cut: v.optional(v.array(v.id("task_comments"))),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_task", ["task_id"])
    .index("by_conversation", ["conversation_id"])
    .index("by_user_id", ["user_id"]),
};
