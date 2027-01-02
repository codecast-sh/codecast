import { defineTable } from "convex/server";
import { v } from "convex/values";

// Places along a long conversation whose line number is known, so a read deep
// in it starts near its lines instead of at the first message (lib/lineMarks.ts).
// One row per conversation that had such a read; most have none.
export const lineMarkTables = {
  line_marks: defineTable({
    conversation_id: v.id("conversations"),
    // Oldest first. `line` messages that take a line stand at or before the position.
    marks: v.array(v.object({ timestamp: v.number(), creation_time: v.number(), line: v.number() })),
  })
    .index("by_conversation", ["conversation_id"]),
};
