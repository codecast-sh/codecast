// A message named by its session and line (`jx72x09:3091`, the numbering
// `cast read` prints) resolved to the message itself, for the web's message
// pill and card. Lines count a session's non-empty messages from the start,
// so finding one means scanning up to it from the nearest saved mark; this action steps the scan
// (conversations.scanLinesForViewer) until every asked line is found. It is
// its own small module so a call does not load conversations.ts.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { action } from "./functions";
import { internal } from "./_generated/api";
import type { ScanCursor } from "./lib/conversationRead";
import { MARK_AFTER_STEPS } from "./lib/lineMarks";

/** Lines one call resolves at most; a page citing more asks again. */
const MAX_LINES = 200;

/** Scan steps one call takes at most (each reads up to READ_STEP_BYTES). */
const MAX_STEPS = 200;

export const resolve = action({
  args: { session: v.string(), lines: v.array(v.number()) },
  handler: async (ctx, args): Promise<{ conversation_id: string | null; ids: Record<string, string> }> => {
    const userId = await getAuthUserId(ctx);
    const lines = [...new Set(args.lines.filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b).slice(0, MAX_LINES);
    if (!userId || lines.length === 0) return { conversation_id: null, ids: {} };
    const ids: Record<string, string> = {};
    let conversationId: string | null = null;
    let after: ScanCursor | undefined;
    let nextLine: number | undefined;
    for (let step = 0; step < MAX_STEPS; step++) {
      const res: any = await ctx.runQuery(internal.conversations.scanLinesForViewer, {
        user_id: userId,
        // Every step after the first names the conversation the first resolved,
        // so a short id shared by several cannot switch mid-scan.
        session: conversationId ?? args.session,
        lines: lines.filter((n) => !(String(n) in ids)),
        after,
        next_line: nextLine,
      });
      if (res.error) return { conversation_id: null, ids: {} };
      conversationId = res.conversation_id;
      for (const f of res.found) ids[String(f.line)] = f.id;
      if (!res.cursor) {
        if (step + 1 >= MARK_AFTER_STEPS) await ctx.scheduler.runAfter(0, internal.lineMarks.extend, { conversation_id: res.conversation_id });
        break;
      }
      after = res.cursor;
      nextLine = res.next_line;
    }
    return { conversation_id: conversationId, ids };
  },
});
