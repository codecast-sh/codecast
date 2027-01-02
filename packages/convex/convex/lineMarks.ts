import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { comparePosition, streamMessageRows, type ScanPosition } from "./lib/conversationRead";
import { isNonEmptyMessage, lineMarks, MARK_EVERY_ROWS, MARK_SETTLED_MS, pastMark, saveLineMarks, type LineMark } from "./lib/lineMarks";

/**
 * Lay line marks (lib/lineMarks.ts) from a conversation's last one on, one
 * scan step per run, until the settled messages are covered. The count and the
 * marks commit together, so a message written meanwhile makes this run again
 * rather than leave a wrong mark.
 */
export const extend = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ added: number; more: boolean }> => {
    const marks = await lineMarks(ctx, args.conversation_id);
    const last = marks.at(-1);
    const settled = Date.now() - MARK_SETTLED_MS;
    const added: LineMark[] = [];
    let line = last?.line ?? 0;
    let rows = 0;
    let prev: ScanPosition | undefined;
    // A mark covers every row at its position, so one is laid only once the scan is past it.
    let passed: LineMark | undefined;
    let ended = false;
    const cursor = await streamMessageRows(ctx, args.conversation_id, last && pastMark(last), "asc", (m) => {
      if (m.timestamp >= settled) return (ended = true);
      const at = { timestamp: m.timestamp, creation_time: m._creationTime };
      if (prev && comparePosition(prev, at) !== 0) {
        passed = { ...prev, line };
        if (rows >= MARK_EVERY_ROWS) {
          added.push(passed);
          rows = 0;
        }
      }
      prev = at;
      rows++;
      if (isNonEmptyMessage(m)) line++;
    });
    const more = !!cursor && !ended;
    if (more && passed && passed !== added.at(-1)) added.push(passed);
    if (added.length) await saveLineMarks(ctx, args.conversation_id, [...marks, ...added]);
    if (more && added.length) await ctx.scheduler.runAfter(0, internal.lineMarks.extend, args);
    return { added: added.length, more };
  },
});
