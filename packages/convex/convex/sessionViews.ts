// The session view log: which session each of a person's devices had open,
// and when (`cast viewed`). Web and desktop windows write it through their
// presence report (pushRouter.reportPresence); the phone app, which must not
// touch desktop presence (it holds phone pushes and feeds the team roster),
// writes it through reportView here. The write rule is lib/sessionViews.ts.
//
// The log is the person's own: the reader answers only the token's person,
// with times and session ids, never titles or text.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { RECORDS_KEPT } from "./lib/recordsKept";
import { verifyApiToken } from "./apiTokens";
import { isMachineDeliveredMessage } from "@codecast/shared/contracts";
import { canAccessConversation } from "./lib/access";
import { leavesNoMemory } from "./lib/searchSelf";
import { approxMessageBytes, MESSAGE_SCAN_BYTE_LIMIT } from "./userMessagesFilter";
import { VIEW_RETENTION_MS, VIEW_STALE_MS, previousVisit, recordView, viewEnd, type ViewCloseReason } from "./lib/sessionViews";

/** The phone app's report: the session its foregrounded session screen shows,
 *  or none once it leaves that screen (`hidden` when the app went to the
 *  background). `idle_ms` is the time since the last touch, a duration so the
 *  phone's clock cannot skew it. `ended_at` is the phone's own time of a hide:
 *  iOS can hold a background report until the app resumes, and the row should
 *  end when the app left, not when the report arrived. */
export const reportView = mutation({
  args: {
    client_id: v.string(),
    surface: v.string(),
    viewing_conversation_id: v.optional(v.id("conversations")),
    hidden: v.optional(v.boolean()),
    idle_ms: v.optional(v.number()),
    ended_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return;
    const now = Date.now();
    await recordView(ctx, userId, { surface: args.surface, clientId: args.client_id }, {
      viewing: args.viewing_conversation_id ?? null,
      focused: true,
      hidden: args.hidden === true,
      ...(args.idle_ms !== undefined ? { lastInputAt: now - Math.max(0, args.idle_ms) } : {}),
      ...(args.ended_at !== undefined ? { endedAt: args.ended_at } : {}),
    }, now);
  },
});

const VIEWED_PAGE_MAX = 1000;

export type ViewedRow = {
  at: number;
  until: number | null;
  closed_by: ViewCloseReason | null;
  session: string;
  conversation_id: string;
  surface: string;
};

/** One page of the person's views that began at or after `since`, oldest
 *  first. `next` is the cursor for the following page, null once read. */
export const viewedSince = query({
  args: { api_token: v.string(), since: v.number(), cursor: v.optional(v.string()), limit: v.optional(v.number()), agent_read: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ views: ViewedRow[]; next: string | null }> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const numItems = Math.max(1, Math.min(args.limit ?? VIEWED_PAGE_MAX, VIEWED_PAGE_MAX));
    const page = await ctx.db
      .query("session_views")
      .withIndex("by_user_since", (q) => q.eq("user_id", auth.userId).gte("since", args.since))
      .order("asc")
      .paginate({ cursor: args.cursor ?? null, numItems });
    const now = Date.now();
    const shortIds = new Map<string, string>();
    const hidden = new Set<string>();
    const views: ViewedRow[] = [];
    for (const row of page.page as Doc<"session_views">[]) {
      const id = String(row.conversation_id);
      if (!shortIds.has(id)) {
        const c = await ctx.db.get(row.conversation_id);
        shortIds.set(id, c?.short_id ?? id.slice(0, 7));
        if (args.agent_read && c && leavesNoMemory(c)) hidden.add(id);
      }
      if (hidden.has(id)) continue;
      views.push({ at: row.since, ...viewEnd(row, now), session: shortIds.get(id)!, conversation_id: id, surface: row.surface });
    }
    return { views, next: page.isDone ? null : page.continueCursor };
  },
});

// How many of the person's views of one session the reader looks through, how
// many new messages it counts before it says "99+", and how many message rows
// and bytes it walks to count them (a session of mostly tool-only turns reaches
// the scan limits long before it has 99 messages with text: then the count is a
// floor and `more` says so).
const VISIT_ROWS = 50;
const NEW_COUNT_MAX = 99;
const NEW_COUNT_SCAN = 300;

/** `surface` is the device the person last read it on, or PROMPT_SURFACE when
 *  the point is a prompt they wrote (a terminal the view log never sees), which
 *  names no device. */
export type PreviousVisit = { until: number; surface: string; new_count: number; more: boolean };
export const PROMPT_SURFACE = "prompt";

/** Where the caller stopped reading a session, on any of their devices, and
 *  how many messages came after (the "you stopped here" line in the
 *  transcript). Reads only the caller's own rows, like `viewedSince`; the rule
 *  for which view counts is `previousVisit` in lib/sessionViews.ts. A prompt
 *  the caller wrote after that view (from a terminal, which the view log never
 *  sees) proves they had read everything before it, as the device-local "New"
 *  rule treats it, so the point moves up to their latest one (and names no
 *  device: the surface is "prompt", not where the older view was). `client_id` is
 *  the asking client's presence id, so its own open row ends now and another
 *  device's open row counts. Null when no earlier view qualifies or nothing
 *  came after the point. A message is a prompt, or an assistant turn: replies
 *  with text and no user row between them (a prompt, a task notification) are
 *  one turn, as a person reads them. */
export const previousVisitOf = query({
  args: { conversation_id: v.id("conversations"), client_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<PreviousVisit | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return null;
    const rows = await ctx.db
      .query("session_views")
      .withIndex("by_user_conversation", (q) => q.eq("user_id", userId).eq("conversation_id", args.conversation_id))
      .order("desc")
      .take(VISIT_ROWS);
    const visit = previousVisit(rows, Date.now(), args.client_id);
    if (!visit) return null;
    // Each walk below reads at most NEW_COUNT_SCAN rows and MESSAGE_SCAN_BYTE_LIMIT bytes.
    const budget = () => {
      let rowsRead = 0;
      let bytes = 0;
      return {
        room: () => rowsRead < NEW_COUNT_SCAN && bytes < MESSAGE_SCAN_BYTE_LIMIT,
        walk: (m: Doc<"messages">) => { rowsRead++; bytes += approxMessageBytes(m as any); },
      };
    };
    // The person's latest prompt after the view, newest first, through the prompt index.
    let until = visit.until;
    let ownPrompt = false;
    const promptScan = budget();
    const promptsAfter = ctx.db
      .query("messages")
      .withIndex("by_conversation_nav_prompt", (q) => q.eq("conversation_id", args.conversation_id).eq("nav_prompt", true).gt("timestamp", until))
      .order("desc");
    for await (const m of promptsAfter) {
      if (!promptScan.room()) break;
      promptScan.walk(m);
      // A notice codecast or another session delivered under the person's id is not something they typed.
      if (String(m.from_user_id ?? conversation.user_id) === String(userId) && !isMachineDeliveredMessage(m.content)) { until = m.timestamp; ownPrompt = true; break; }
    }
    // Then what came after the point, oldest first. What a person reads as a
    // message: a prompt, or an agent turn, a run of replies with text that no
    // user row breaks (a prompt, a task or monitor notification, a continue
    // notice). Tool results don't break a turn, and they and tool-only turns
    // are not counted.
    const scan = budget();
    let more = false;
    let count = 0;
    let inTurn = false; // a reply with text was counted and no user row has come since
    const after = ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id).gt("timestamp", until));
    for await (const m of after) {
      if (count > NEW_COUNT_MAX) break;
      if (!scan.room()) { more = true; break; }
      scan.walk(m);
      if (m.role === "user") {
        if (m.nav_prompt) count++;
        if (m.nav_prompt || !m.tool_results?.length) inTurn = false;
      } else if (m.role === "assistant" && !inTurn && (!!m.content?.trim() || !!m.encrypted_content)) {
        count++;
        inTurn = true;
      }
    }
    // Nothing with text inside the scan window, but rows beyond it: there is news, its count unknown.
    if (count === 0 && !more) return null;
    return { ...visit, ...(ownPrompt ? { surface: PROMPT_SURFACE } : {}), until, new_count: Math.min(count, NEW_COUNT_MAX), more: more || count > NEW_COUNT_MAX };
  },
});

const SWEEP_BATCH = 500;

/** Close the rows of clients that stopped reporting (a closed tab, a sleeping
 *  machine, a killed app) at their last confirmation. */
export const closeStale = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const rows = await ctx.db
      .query("session_views")
      .withIndex("by_until_seen", (q) => q.eq("until", undefined).lte("seen_at", Date.now() - VIEW_STALE_MS))
      .take(SWEEP_BATCH);
    for (const row of rows) await ctx.db.patch(row._id, { until: row.seen_at, closed_by: "stale" });
    if (rows.length === SWEEP_BATCH) await ctx.scheduler.runAfter(1000, (internal as any).sessionViews.closeStale, {});
    return rows.length;
  },
});

/** Delete rows older than the log keeps. */
export async function pruneOldViews(ctx: MutationCtx, kept = RECORDS_KEPT): Promise<number> {
  if (kept) return 0;
  const old = await ctx.db
    .query("session_views")
    .withIndex("by_since", (q) => q.lt("since", Date.now() - VIEW_RETENTION_MS))
    .take(SWEEP_BATCH);
  for (const row of old) await ctx.db.delete(row._id);
  if (old.length === SWEEP_BATCH) await ctx.scheduler.runAfter(1000, (internal as any).sessionViews.prune, {});
  return old.length;
}

export const prune = internalMutation({
  args: {},
  handler: (ctx): Promise<number> => pruneOldViews(ctx),
});
