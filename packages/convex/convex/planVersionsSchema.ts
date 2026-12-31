// Plan versions: every text a plan doc held, one row each. docs/architecture/plan-mode-versions.md
//
// A row is written once and never changed. An `agent` row is a version the
// agent made: the tool call's id and the time of the call tell it apart from
// every other, whichever machine or session sent it. An `edit` row is text a
// person typed into the doc, kept before an agent's version replaced it.
// The doc shows the newest `agent` version by `called_at`; an older one that
// arrives late is stored and never shown over it.
//
// The plan review rounds point at a row (`plan_versions._id`) and read its
// text and hash from it, rather than keeping a copy of their own.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const planVersionKindValidator = v.union(v.literal("agent"), v.literal("edit"));

export const planVersionTables = {
  plan_versions: defineTable({
    /** Whose plan: a held tool call id is held for this person, whichever session sends it. */
    user_id: v.id("users"),
    doc_id: v.id("docs"),
    /** The plan the doc feeds; its readers are this row's readers. */
    plan_id: v.optional(v.id("plans")),
    /** The session that sent it (an `edit` row names none), as the row and as the id the CLI knows it by. */
    conversation_id: v.optional(v.id("conversations")),
    session_id: v.optional(v.string()),
    kind: planVersionKindValidator,
    /** The ExitPlanMode tool call (`toolu_...`): the same in every copy of a transcript. Absent on an `edit` row. */
    tool_use_id: v.optional(v.string()),
    /** When the tool call was made, from the transcript. For an `edit` row, when the person's text was last written. */
    called_at: v.number(),
    /** The text as the doc holds it (title heading included) and its sha-256, hex. */
    content: v.string(),
    hash: v.string(),
    created_at: v.number(),
  })
    .index("by_user_tool", ["user_id", "tool_use_id"])
    .index("by_user", ["user_id"])
    .index("by_doc_called", ["doc_id", "called_at"])
    .index("by_doc_hash", ["doc_id", "hash", "called_at"])
    .index("by_plan_called", ["plan_id", "called_at"])
    .index("by_conversation_called", ["conversation_id", "called_at"]),
};
