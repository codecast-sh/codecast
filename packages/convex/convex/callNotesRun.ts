// Writing a call's full notes (lib/callNotes) once its summary is done:
// transcripts.setSummary schedules generateNotes after a written summary.

import { v } from "convex/values";
import { internalAction, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { postMessages, replyText } from "./lib/anthropic";
import {
  NOTES_MIN_COVERAGE,
  callNotesCoverage,
  callNotesRequest,
  callNotesSource,
  callNotesValidator,
  parseCallNotesReply,
  type CallNotes,
  type CallSummaryKind,
} from "./lib/callNotes";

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
    const write = async (): Promise<CallNotes> => {
      const response = await postMessages(callNotesRequest(source, t), { gate: { ctx, scope: { workspace: `team:${t.team_id}` } } });
      if (!response) throw new Error("ANTHROPIC_API_KEY not configured");
      if (!response.ok) throw new Error(`Anthropic ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const data = await response.json();
      if (data.stop_reason === "max_tokens") throw new Error(`Notes cut off at max_tokens (${data.usage?.output_tokens} tokens)`);
      return parseCallNotesReply(replyText(data), t.last_seq);
    };
    try {
      // A reply that stopped after the opening topics gets one more try; the
      // one reaching further into the call is kept.
      let notes = await write();
      if (callNotesCoverage(notes, t.last_seq) < NOTES_MIN_COVERAGE) {
        const again = await write().catch(() => null);
        if (again && callNotesCoverage(again, t.last_seq) > callNotesCoverage(notes, t.last_seq)) notes = again;
      }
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

/**
 * Write full notes for ended calls that have a summary and no notes: one call
 * by its short id, or every one since `since`. Dry run by default.
 *
 *   packages/convex/run.sh callNotesRun:backfillNotes '{"call":"cl-287","dryRun":false}'
 *   packages/convex/run.sh callNotesRun:backfillNotes '{"since":1797000000000}'
 */
export const backfillNotes = internalMutation({
  args: { call: v.optional(v.string()), since: v.optional(v.number()), dryRun: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const rows = args.call
      ? await ctx.db.query("transcripts").withIndex("by_short_id", (q) => q.eq("short_id", args.call!)).collect()
      : args.since !== undefined
        ? await ctx.db.query("transcripts").withIndex("by_status", (q) => q.eq("status", "ended").gte("_creationTime", args.since!)).collect()
        : [];
    const owed = rows.filter((t) => t.status === "ended" && t.summary_status === "done" && (args.call ? true : !t.notes));
    if (args.dryRun !== false) return { dryRun: true, calls: owed.map((t) => t.short_id ?? t._id) };
    for (const [i, t] of owed.entries()) {
      await ctx.db.patch(t._id, { notes_status: "pending" });
      await ctx.scheduler.runAfter(i * 2_000, internal.callNotesRun.generateNotes, { transcript_id: t._id });
    }
    return { dryRun: false, calls: owed.map((t) => t.short_id ?? t._id) };
  },
});
