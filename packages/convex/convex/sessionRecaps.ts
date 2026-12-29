// "Since you looked": the recap tile under the "you stopped here" line (the
// client draws it, hooks/useRecap). The point is the one
// sessionViews.previousVisitOf names; this module answers what happened after
// it, from the cheap model, once per person and starting message.
//
//   request   (sessionRecapAsk.ts) the client asks when a session has been open
//             a few seconds with the tile due. It checks the caller's access,
//             finds the first message after the point (the cache key with the
//             caller and the conversation), and inserts a pending row and
//             schedules `generate` only when no row exists, or the one it has
//             failed a while ago or is out of date. A second open, or another
//             device, from the same point finds the row.
//   generate  reads the messages after the point the way Ask reads a session
//             (toAskLine), asks the model through the shared call (callModelMetered,
//             the vendor gate) and keeps the bullets that cite a message it was
//             shown. A gap too long to read message by message reads the stored
//             session insights and idle summary instead, each anchored on the
//             message it was written at (and, with fewer than a few of them,
//             the newest messages after the last one, numbered on from them).
//   forVisit  the caller's own row; null when no row exists for this visit yet;
//             and, when the caller may not read the session (or the feature is off
//             for it), a failed view with `denied: true`, so a client tells "no
//             access" from "no note yet". A client that does not know `denied`
//             reads it as a failed note.
//
// Every read goes through the caller's own id and canAccessConversation, so a
// teammate gets nothing, and the rows hold no title or text beyond the bullets.
// "Waiting on you" is not here: the client builds it from the session's open
// decisions and questions, which are real records.

import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalAction, internalMutation, internalQuery, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { canAccessConversation } from "./lib/access";
import { callModelMetered } from "./lib/anthropic";
import { isNonEmptyMessage } from "./lib/conversationBasics";
import { toAskLine, type AskLine, type AskMessage } from "./lib/sessionAsk";
import { RECAP_MIN_SUMMARIES, RECAP_REFRESH_MESSAGES, RECAP_SCAN_ROWS, RECAP_TAIL_ROWS, groundBullets, recapModelError, recapRequest, type RecapEntry, type RecapSource } from "./lib/sessionRecap";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { approxMessageBytes, MESSAGE_SCAN_BYTE_LIMIT } from "./userMessagesFilter";

export const FEATURE = "session_recap" as const;

/** Whether the "Since you looked" recap feature is on for this conversation's workspace. */
export const recapFeatureOn = (ctx: QueryCtx, conv: Pick<Doc<"conversations">, "team_id" | "user_id">) =>
  workspaceHasFeature(ctx, { team_id: conv.team_id, user_id: conv.user_id }, FEATURE);

/** A pending row that never settled (a timeout, a restart) fails after this. */
export const PENDING_EXPIRE_MS = 5 * 60 * 1000;
/** A failed row is asked again by the next open once this has passed. */
export const RETRY_AFTER_MS = 5 * 60 * 1000;
const RECAP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MODEL_MS = 60_000;
const INSIGHT_ROWS = 40;

type Bullets = NonNullable<Doc<"session_recaps">["bullets"]>;
/** `point` is the one asked for; `stale` says enough messages came after what the note read that the next open writes it again. `denied`: the caller may not read the session (or the feature is off for it): no note exists for them, whatever was cached. */
export type RecapView = { status: "pending" | "ready" | "failed"; mode: "messages" | "summaries" | null; bullets: Bullets; point: number; stale: boolean; denied?: true };

/** The first message after the point: with the caller and the conversation, the key the recap is cached under. */
export async function startMessage(ctx: QueryCtx, conversationId: Id<"conversations">, point: number) {
  return ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversationId).gt("timestamp", point))
    .order("asc")
    .first();
}

/** Whether RECAP_REFRESH_MESSAGES messages with text came after `after`. */
export async function newerMessages(ctx: QueryCtx, conversationId: Id<"conversations">, after: number): Promise<boolean> {
  const rows = ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversationId).gt("timestamp", after))
    .order("asc");
  let seen = 0;
  let found = 0;
  for await (const m of rows) {
    if (++seen > RECAP_REFRESH_MESSAGES * 4) break;
    if (isNonEmptyMessage(m) && ++found >= RECAP_REFRESH_MESSAGES) return true;
  }
  return false;
}

/** The caller and their conversation, or null when they are not signed in or may not read it. */
export async function readerOf(ctx: QueryCtx, conversationId: Id<"conversations">) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return null;
  return { userId, conversation };
}

export const rowFor = (ctx: QueryCtx, userId: Id<"users">, conversationId: Id<"conversations">, start: Id<"messages">) =>
  ctx.db
    .query("session_recaps")
    .withIndex("by_conversation_user_start", (q) => q.eq("conversation_id", conversationId).eq("user_id", userId).eq("start_message_id", start))
    .first();

/** The caller's recap for the stretch after `point`, null when none was asked for yet, or a `denied` view when they may not read the session. */
export const forVisit = query({
  args: { conversation_id: v.id("conversations"), point: v.number() },
  handler: async (ctx, args): Promise<RecapView | null> => {
    const reader = await readerOf(ctx, args.conversation_id);
    // Not null: null is "no note yet for this visit", and a client keeps what it drew for that. A client that lost access must tell.
    if (!reader || !(await recapFeatureOn(ctx, reader.conversation))) return { status: "failed", mode: null, bullets: [], point: args.point, stale: false, denied: true };
    const start = await startMessage(ctx, args.conversation_id, args.point);
    if (!start) return null;
    const row = await rowFor(ctx, reader.userId, args.conversation_id, start._id);
    if (!row) return null;
    const stale = row.status === "ready" && row.covered_at !== undefined && (await newerMessages(ctx, args.conversation_id, row.covered_at));
    return { status: row.status, mode: row.mode ?? null, bullets: row.bullets ?? [], point: args.point, stale };
  },
});

export const row = internalQuery({
  args: { id: v.id("session_recaps") },
  handler: (ctx, args) => ctx.db.get(args.id),
});

type Window =
  | { error: string }
  | {
      title: string;
      /** Messages after the point, oldest first (the newest rows when `newestOnly` is set). */
      lines: Array<AskLine & { id: string; at: number }>;
      /** The window has more rows than one recap reads. */
      more: boolean;
      /** Stored summaries of the stretch, oldest first, each anchored on a message. */
      entries: Array<RecapEntry>;
      /** `lines` are only the newest rows of a longer stretch. */
      newestOnly: boolean;
      /** The timestamp of the newest message the stretch read. */
      coveredAt: number;
    };

/**
 * What the model may be shown for one person's stretch: the messages after the
 * point as Ask reads them, or (a stretch past RECAP_SCAN_ROWS rows or the byte
 * limit) the session's stored summaries after the point. Reads as the person,
 * behind the same access check as the read that asked.
 */
export const readWindow = internalQuery({
  args: { user_id: v.id("users"), conversation_id: v.id("conversations"), point: v.number(), tail: v.optional(v.boolean()), after: v.optional(v.number()), skip: v.optional(v.array(v.string())) },
  handler: async (ctx, args): Promise<Window> => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, args.user_id, conversation))) return { error: "no access" };
    const order = args.tail ? "desc" : "asc";
    // From a summary's message on, that message included: another message may share its timestamp. The summary's own message is skipped below, and still counts as a row read.
    const from = args.after !== undefined && args.after > args.point ? args.after : undefined;
    const skip = new Set(args.skip ?? []);
    const rows = ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => (from !== undefined ? q.eq("conversation_id", args.conversation_id).gte("timestamp", from) : q.eq("conversation_id", args.conversation_id).gt("timestamp", args.point)))
      .order(order);
    const maxRows = args.tail ? RECAP_TAIL_ROWS : RECAP_SCAN_ROWS;
    const read: Array<AskLine & { id: string; at: number }> = [];
    let bytes = 0;
    let seen = 0;
    let more = false;
    let coveredAt = args.point;
    for await (const m of rows) {
      if (seen >= maxRows || bytes >= MESSAGE_SCAN_BYTE_LIMIT) { more = true; break; }
      seen++;
      coveredAt = Math.max(coveredAt, m.timestamp);
      bytes += approxMessageBytes(m as any);
      if (skip.has(m._id) || !isNonEmptyMessage(m)) continue;
      const line = toAskLine(m as unknown as AskMessage, 0, []);
      // A tool result alone says nothing the call before it did not.
      if (line.kind === "result" && !line.error) continue;
      read.push({ ...line, id: m._id, at: m.timestamp });
    }
    if (args.tail) read.reverse();
    const lines = read.map((l, i) => ({ ...l, line: i + 1 }));
    const entries: RecapEntry[] = [];
    if (more && !args.tail) {
      // The newest rows: the index runs oldest first, and a long gap lies at the newest end.
      const insights = await ctx.db.query("session_insights").withIndex("by_conversation_id", (q) => q.eq("conversation_id", args.conversation_id)).order("desc").take(INSIGHT_ROWS);
      for (const i of insights.filter((r) => r.generated_at > args.point).sort((a, b) => a.generated_at - b.generated_at)) {
        // The message the insight was written after: its source.
        const anchor = await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id).gt("timestamp", args.point).lte("timestamp", i.generated_at))
          .order("desc")
          .first();
        if (!anchor) continue;
        const changes = i.key_changes?.length ? ` Changed: ${i.key_changes.join("; ")}.` : "";
        entries.push({ at: anchor.timestamp, message_id: anchor._id, text: `${i.headline ? `${i.headline}: ` : ""}${i.summary}${changes}` });
      }
      const last = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id)).order("desc").first();
      if (last) coveredAt = Math.max(coveredAt, last.timestamp);
      if (last && last.timestamp > args.point && conversation.idle_summary) entries.push({ at: last.timestamp, message_id: last._id, overall: true, text: `Overall state of the session, not only this stretch: ${conversation.idle_summary}` });
    }
    return { title: conversation.title || "Untitled session", lines, more, entries, newestOnly: !!args.tail && more, coveredAt };
  },
});

export const settle = internalMutation({
  args: {
    id: v.id("session_recaps"),
    mode: v.optional(v.union(v.literal("messages"), v.literal("summaries"))),
    bullets: v.optional(v.array(v.object({
      group: v.union(v.literal("did"), v.literal("changed")),
      text: v.string(),
      message_id: v.string(),
      at: v.number(),
      line: v.optional(v.number()),
    }))),
    error_code: v.optional(v.string()),
    /** A clipped reason beside the code, for whoever looks into a failure. Never returned to a client. */
    error_detail: v.optional(v.string()),
    covered_at: v.optional(v.number()),
    /** The ask (the row's `created_at` when it was made) this answer is for. Optional for jobs scheduled before it existed. */
    ask: v.optional(v.number()),
  },
  handler: async (ctx, { id, ask, ...result }) => {
    // The conversation may have been deleted, and its rows purged, mid-answer.
    const row = await ctx.db.get(id);
    if (!row || row.status !== "pending") return;
    // A newer ask has the row now: this answer belongs to the one before it.
    if (ask !== undefined && row.created_at !== ask) return;
    // A rewrite that found nothing to say keeps the note the person had, and still counts as read up to covered_at: it is not asked again until more comes.
    const { bullets, mode, ...rest } = result;
    const keeps = bullets?.length === 0 && (row.bullets?.length ?? 0) > 0;
    await ctx.db.patch(id, { ...rest, ...(keeps || bullets === undefined ? {} : { bullets }), ...(keeps || mode === undefined ? {} : { mode }), status: bullets ? "ready" : "failed", generated_at: Date.now() });
  },
});

export const expire = internalMutation({
  args: { id: v.id("session_recaps"), ask: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const r = await ctx.db.get(args.id);
    // Each ask schedules its own timer: one from an earlier ask must not fail the ask that came after it.
    if (r?.status === "pending" && (args.ask === undefined || r.created_at === args.ask)) await ctx.db.patch(args.id, { status: "failed", error_code: "TIMEOUT", error_detail: undefined, generated_at: Date.now() });
  },
});

/** Write one pending recap for the person who asked it. */
export const generate = internalAction({
  args: { id: v.id("session_recaps"), ask: v.optional(v.number()) },
  handler: async (ctx, args): Promise<void> => {
    const r: Doc<"session_recaps"> | null = await ctx.runQuery((internal as any).sessionRecaps.row, { id: args.id });
    if (!r || r.status !== "pending" || (args.ask !== undefined && r.created_at !== args.ask)) return;
    const ask = r.created_at;
    const fail = (error_code: string, error_detail?: string) => ctx.runMutation((internal as any).sessionRecaps.settle, { id: args.id, ask, error_code, ...(error_detail ? { error_detail } : {}) });
    try {
      const read = (tail?: boolean, after?: { at: number; skip: string[] }): Promise<Window> => ctx.runQuery((internal as any).sessionRecaps.readWindow, { user_id: r.user_id, conversation_id: r.conversation_id, point: r.point, ...(tail ? { tail } : {}), ...(after ? { after: after.at, skip: after.skip } : {}) });
      let win = await read();
      if ("error" in win) return void (await fail("FORBIDDEN"));
      let useEntries = win.more && win.entries.length > 0;
      // A gap past one read with no stored summaries: the newest rows, which say where it ended up.
      if (win.more && !useEntries) {
        const tail = await read(true);
        if ("error" in tail) return void (await fail("FORBIDDEN"));
        win = tail;
      }
      // Too few summaries to say where the gap ended up: the newest messages after the last of them join the list.
      let after: Window | null = null;
      if (useEntries && win.entries.length < RECAP_MIN_SUMMARIES) {
        const anchors = win.entries.filter((e) => !e.overall);
        const tail = await read(true, anchors.length > 0 ? { at: Math.max(...anchors.map((e) => e.at)), skip: anchors.map((e) => e.message_id) } : undefined);
        if ("error" in tail) return void (await fail("FORBIDDEN"));
        if (tail.lines.length > 0) after = tail;
      }
      if (!useEntries && win.lines.length === 0) return void (await fail("EMPTY"));
      const input = useEntries
        ? { title: win.title, entries: win.entries, ...(after ? { lines: after.lines, newestOnly: true } : {}) }
        : { title: win.title, lines: win.lines, newestOnly: win.newestOnly };
      const { request, sources } = recapRequest(input);
      const byLine = new Map<number, RecapSource>();
      if (useEntries) {
        const entries = win.entries;
        entries.forEach((e, i) => byLine.set(i + 1, { line: i + 1, id: e.message_id, at: e.at, numbered: false }));
        // The tail rows are numbered on from the summaries (recapRequest), and a number counted there is no place after the point.
        after?.lines.forEach((l, i) => {
          const n = entries.length + i + 1;
          if (sources.includes(n)) byLine.set(n, { line: n, id: l.id, at: l.at, numbered: false });
        });
      } else for (const l of win.lines) if (sources.includes(l.line)) byLine.set(l.line, { line: l.line, id: l.id, at: l.at, numbered: !win.newestOnly });
      const answer = await callModelMetered({
        ...request,
        label: "Session recap",
        timeout_ms: MODEL_MS,
        gate: { ctx, scope: { conversationId: r.conversation_id } },
      });
      if (!answer.reply) {
        const why = recapModelError(answer.error);
        return void (await fail(why.code, why.detail));
      }
      const bullets = groundBullets(answer.reply.text, byLine);
      await ctx.runMutation((internal as any).sessionRecaps.settle, { id: args.id, ask, mode: useEntries ? "summaries" : "messages", bullets, covered_at: win.coveredAt });
    } catch (error) {
      console.error("Session recap failed:", error instanceof ConvexError ? error.data : error);
      await fail("FAILED");
    }
  },
});

const PRUNE_BATCH = 500;

/** Delete rows older than the cache keeps. */
export const prune = internalMutation({
  args: {},
  handler: async (ctx: MutationCtx): Promise<number> => {
    const old = await ctx.db.query("session_recaps").withIndex("by_created", (q) => q.lt("created_at", Date.now() - RECAP_RETENTION_MS)).take(PRUNE_BATCH);
    for (const row of old) await ctx.db.delete(row._id);
    if (old.length === PRUNE_BATCH) await ctx.scheduler.runAfter(1000, (internal as any).sessionRecaps.prune, {});
    return old.length;
  },
});
