// The shape of a session's stop record (lib/stopRecord.ts), apart so schema.ts loads nothing else.
import { v } from "convex/values";

export const stopRecordValidator = v.object({
  at: v.number(), // the hide stamp the stop wrote; the record speaks only while the row still carries that stamp
  cause: v.string(),
  user_id: v.optional(v.id("users")), // the person whose act it was
  session: v.optional(v.string()), // the session that did it for them
  run_id: v.optional(v.string()), // the workflow run that ended its own station's session
  device_id: v.optional(v.string()), // the machine the session ran on
  gone_at: v.optional(v.number()), // when that machine reported the session's process gone
});
export const stoppedByValidator = v.object({ user_id: v.optional(v.id("users")), session: v.optional(v.string()), run_id: v.optional(v.string()) });
