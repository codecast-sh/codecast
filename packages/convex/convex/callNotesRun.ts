// Writing a call's full notes (lib/callNotes) once its summary is done:
// transcripts.setSummary schedules generateNotes after a written summary.

import { v } from "convex/values";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { postMessages, replyText } from "./lib/anthropic";
import { callNotesRequest, callNotesSource, callNotesValidator, parseCallNotesReply, type CallSummaryKind } from "./lib/callNotes";

/** The strong model writes up to 8,000 tokens of notes, which alone can take over two minutes. */
const NOTES_MS = 4 * 60_000;

/** A call's full notes (lib/callNotes): a stronger model over the whole
 *  transcript once the call has ended and its summary is written. A call too
 *  short to need more than its summary is "skipped". */
export const generateNotes = internalAction({
  args: { transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<void> => {
    const t: { kind: CallSummaryKind; status: string; team_id: string; started_at: number; ended_at?: number; last_seq: number; lines: Array<{ seq: number; speaker: string; text: string }> } | null =
      await ctx.runQuery(internal.transcripts.getForSummary, { transcript_id: args.transcript_id });
    if (!t || t.status !== "ended") return;
    const source = callNotesSource(t.lines, t.kind);
    if (source === null) {
      await ctx.runMutation(internal.callNotesRun.setNotes, { transcript_id: args.transcript_id, notes_status: "skipped" });
      return;
    }
    try {
      const response = await postMessages(callNotesRequest(source, t), { timeout_ms: NOTES_MS, gate: { ctx, scope: { workspace: `team:${t.team_id}` } } });
      if (!response) throw new Error("ANTHROPIC_API_KEY not configured");
      if (!response.ok) throw new Error(`Anthropic ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const data = await response.json();
      if (data.stop_reason === "max_tokens") throw new Error(`Notes cut off at max_tokens (${data.usage?.output_tokens} tokens)`);
      const notes = parseCallNotesReply(replyText(data), t.last_seq);
      await ctx.runMutation(internal.callNotesRun.setNotes, { transcript_id: args.transcript_id, notes_status: "done", notes });
    } catch (err) {
      console.error("Call notes generation failed:", err);
      await ctx.runMutation(internal.callNotesRun.setNotes, { transcript_id: args.transcript_id, notes_status: "failed" });
    }
  },
});

export const setNotes = internalMutation({
  args: {
    transcript_id: v.id("transcripts"),
    notes_status: v.union(v.literal("done"), v.literal("failed"), v.literal("skipped")),
    notes: v.optional(callNotesValidator),
  },
  handler: async (ctx, args) => {
    const t = await ctx.db.get(args.transcript_id);
    if (!t) return;
    await ctx.db.patch(t._id, { notes_status: args.notes_status, ...(args.notes ? { notes: args.notes } : {}) });
  },
});

const BACKFILL_PAGE = 100;

/**
 * Write full notes for ended calls that have a summary and no notes: one call
 * by its short id, or a page of the calls ended since `since`. Dry run by
 * default; `auto` drains the pages. Each run is spaced 2 s apart.
 *
 *   packages/convex/run.sh callNotesRun:backfillNotes '{"call":"cl-287","dryRun":false}'
 *   packages/convex/run.sh callNotesRun:backfillNotes '{"since":1797000000000,"auto":true}'
 */
export const backfillNotes = internalMutation({
  args: {
    call: v.optional(v.string()),
    since: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
    cursor: v.optional(v.string()),
    auto: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun !== false;
    let rows;
    let next: string | null = null;
    if (args.call) {
      rows = await ctx.db.query("transcripts").withIndex("by_short_id", (q) => q.eq("short_id", args.call!)).collect();
    } else if (args.since !== undefined) {
      const page = await ctx.db
        .query("transcripts")
        .withIndex("by_status", (q) => q.eq("status", "ended").gte("_creationTime", args.since!))
        .paginate({ cursor: args.cursor ?? null, numItems: BACKFILL_PAGE });
      rows = page.page;
      next = page.isDone ? null : page.continueCursor;
    } else return { dryRun, calls: [], done: true };
    const owed = rows.filter((t) => t.status === "ended" && t.summary_status === "done" && (args.call ? true : !t.notes));
    if (!dryRun) {
      for (const [i, t] of owed.entries()) {
        await ctx.db.patch(t._id, { notes_status: "pending" });
        await ctx.scheduler.runAfter(i * 2_000, internal.callNotesRun.generateNotes, { transcript_id: t._id });
      }
    }
    console.log(`backfillNotes: ${owed.length} owed of ${rows.length} read${dryRun ? " (dry run)" : ""}${next ? ", more pages" : ""}`);
    if (args.auto && next) {
      await ctx.scheduler.runAfter(dryRun ? 0 : owed.length * 2_000, internal.callNotesRun.backfillNotes, { since: args.since, dryRun, cursor: next, auto: true });
    }
    return { dryRun, calls: owed.map((t) => t.short_id ?? t._id), done: next === null };
  },
});
