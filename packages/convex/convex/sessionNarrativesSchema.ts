import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The overview beside a conversation (sessionNarratives.ts): one per session,
 * the same for everyone who may read the session. Every read checks that
 * access. Rows go with their conversation (lib/conversationRows).
 */
const messageRef = { message_id: v.string(), at: v.number() };
const line = v.object({ text: v.string(), ...messageRef });
const sender = { from: v.union(v.literal("person"), v.literal("session"), v.literal("trigger"), v.literal("agent"), v.literal("summary")), by: v.optional(v.string()) };

/** One thing an older stretch showed (lib/sessionNarrative ChapterNote). */
export const chapterNoteFields = v.object({ n: v.number(), id: v.string(), at: v.number(), text: v.string(), ...sender });

/** A typed message of an older stretch (lib/sessionNarrative RecordLine). */
export const recordLineFields = v.object({ n: v.number(), id: v.string(), at: v.number(), text: v.string(), ...sender, acts: v.optional(v.array(v.string())), image: v.optional(v.string()) });

/** The stretch a first read of a very long session left out: last read before it, first read after it. */
export const skippedFields = v.object({ from: v.number(), to: v.number() });

export const narrativeFields = v.object({
  /** What the session is about. */
  goal: v.string(),
  steps: v.array(v.object({
    ask: v.string(),
    /** Where it was asked, and who by: the record says, never the model. */
    asked: v.object({ ...messageRef, ...sender }),
    /** What happened, each sentence with the message it rests on. Overviews from before Dec 28, 2026 have only `outcome`, and are written again at the next look. */
    story: v.optional(v.array(line)),
    /** The story as one text and the message it ends on, for app versions that draw no story. */
    outcome: v.string(),
    shown: v.object(messageRef),
    end: v.union(v.literal("done"), v.literal("open"), v.literal("replaced")),
    /** The newest picture in the messages the story rests on, and its message. Without `pictured` (before Dec 28, 2026) it is in `shown`. */
    image: v.optional(v.string()),
    pictured: v.optional(v.object(messageRef)),
  })),
  /** What is still to come. */
  left: v.optional(v.array(line)),
  headline: v.string(),
  detail: v.string(),
  needs: v.string(),
  now: v.object(messageRef),
});

export const sessionNarrativeTables = {
  session_narratives: defineTable({
    conversation_id: v.id("conversations"),
    /** `pending` keeps the overview it had until the new one lands. */
    status: v.union(v.literal("pending"), v.literal("ready"), v.literal("failed")),
    narrative: v.optional(narrativeFields),
    /** The conversation's message count and newest message when the overview was written. */
    written_count: v.optional(v.number()),
    covered_at: v.optional(v.number()),
    written_at: v.optional(v.number()),
    skipped: v.optional(skippedFields),
    /** Names the write in progress: a late answer to an earlier one finds another number. */
    asked_at: v.number(),
    /** Someone last had the session open beside its overview. */
    viewed_at: v.number(),
    error_code: v.optional(v.string()),
  }).index("by_conversation", ["conversation_id"]),

  /** What a long session's older stretches are kept as, so a rewrite reads only what came since. Never sent to a client. */
  session_narrative_records: defineTable({
    conversation_id: v.id("conversations"),
    /** The last row the notes cover, and its line number. */
    after: v.object({ timestamp: v.optional(v.number()), creation_time: v.number(), skip: v.number() }),
    n: v.number(),
    /** What people typed in those stretches. Both lists are held to a size (boundRecord). */
    said: v.array(recordLineFields),
    notes: v.array(chapterNoteFields),
    skipped: v.optional(skippedFields),
  }).index("by_conversation", ["conversation_id"]),
};
