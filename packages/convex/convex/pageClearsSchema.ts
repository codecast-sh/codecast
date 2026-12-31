// Pages whose copies at the edge are to be cleared (lib/heldCopies.ts,
// pageClears.ts). One row per page while a clear is asked for or failing.
import { defineTable } from "convex/server";
import { v } from "convex/values";

export const pageClearTables = {
  page_clears: defineTable({
    slug: v.string(),
    /** The latest access change. A clear that began before it does not settle the row. */
    requested_at: v.number(),
    /** Counts the changes, so two within one millisecond still differ. */
    seq: v.number(),
    /** When the next try may run. Absent once it is not tried again. */
    due_at: v.optional(v.number()),
    /** Tries begun since the latest change. */
    attempts: v.number(),
    last_error: v.optional(v.string()),
  })
    .index("by_slug", ["slug"])
    .index("by_due", ["due_at"]),
};
