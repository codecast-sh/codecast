// Marking Vault values in messages codecast already stored
// (packages/convex/scripts/vault-scrub.ts). The daemon redacts a transcript
// before it syncs; text that synced while it had no Vault list stays until
// this takes it out. The caller finds the values, with the daemon's own
// matcher, and sends only where they sit: a row, a path, the hash of the text
// it read and the spans. The marker is written here, so this can never put
// other words in a message, and it acts on the caller's own sessions alone.
import { v } from "convex/values";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { streamMessageRows } from "./conversations";
import { isNonEmptyMessage } from "./lib/conversationBasics";
import { sha256Hex } from "./lib/hash";
import { replacedBy } from "./lib/keepMarks";
import { READ_STEP_BYTES, scanCursorValidator } from "./lib/conversationRead";
import { COPY_TABLES, STORED_TABLES, inUse, linksOf, markSpans, mayRead, reportOnly, sessionField, textsOf, withTexts, type StoredTable, type TextPath } from "./lib/storedText";
import { mirroredContent } from "./searchMirror";
import { navPromptPatch } from "./userMessagesFilter";

const tableValidator = v.union(...STORED_TABLES.map((t) => v.literal(t)));
const pathValidator = v.array(v.union(v.string(), v.number()));

/** Texts one mark call changes at most: one row can hold many (a turn with a result per tool call). */
const MAX_EDITS = 1_000;

async function ownSession(ctx: any, apiToken: string, ref: string) {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) return { error: "Unauthorized: run `cast auth` on this machine" };
  const conversation = (await findConversationByAnyRef(ctx, ref, userId)) as Doc<"conversations"> | null;
  if (!conversation) return { error: `No session of yours matches ${ref}` };
  return { userId, conversation };
}

/**
 * A message's texts that may be marked. A hosted assistant's call runs with
 * the arguments on its message, so those are left as written, for a later
 * scan, while it waits for a person's approval or the turn after it is about
 * to run it (the calls beside it too), and while the turn that wrote it is
 * still going, since it can still come to an approval.
 */
async function messageTexts(ctx: any, conversation: Doc<"conversations">): Promise<(row: any) => { path: TextPath; text: string }[]> {
  const parked = new Set<string>();
  let live = Infinity;
  if (isHostedAgentType(conversation.agent_type)) {
    for (const status of ["waiting", "queued", "running"]) {
      const turns = await ctx.db.query("assistant_turns").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", status)).collect();
      for (const turn of turns) {
        live = Math.min(live, turn._creationTime);
        const call = (turn.continues ? await ctx.db.get(turn.continues) : null)?.pending_call;
        for (const c of [turn.pending_call, call]) if (c) parked.add(c.tool_call_id);
      }
    }
  }
  return (row) => {
    const texts = textsOf("messages", row);
    return row._creationTime >= live || row.tool_calls?.some((c: { id: string }) => parked.has(c.id)) ? texts.filter((t) => t.path[0] !== "tool_calls") : texts;
  };
}

/** One step through a session's messages from the first, each with the line `cast read` gives it; texts only of those since `since`. `link`: whether its share link is on, and how many people opened one signed in (nobody records the rest). */
export const messagePage = query({
  args: { api_token: v.string(), session: v.string(), since: v.optional(v.number()), after: v.optional(scanCursorValidator), next_line: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const own = await ownSession(ctx, args.api_token, args.session);
    if ("error" in own) return { error: own.error };
    const textsIn = await messageTexts(ctx, own.conversation);
    let line = args.next_line ?? 1;
    const rows: { id: string; line?: number; timestamp: number; texts: { path: TextPath; text: string }[] }[] = [];
    const cursor = await streamMessageRows(ctx, own.conversation._id, args.after, "asc", (m) => {
      const at = isNonEmptyMessage(m) ? line++ : undefined;
      if (m.timestamp < (args.since ?? 0)) return;
      const texts = textsIn(m);
      if (texts.length) rows.push({ id: m._id, line: at, timestamp: m.timestamp, texts });
      return rows.length >= 1_000;
    });
    const opened = await ctx.db.query("share_redemptions").withIndex("by_conversation_user", (q) => q.eq("conversation_id", own.conversation._id)).take(1_000);
    return { conversation_id: own.conversation._id as string, short_id: own.conversation.short_id, link: { on: !!own.conversation.share_token, opened_by: opened.length }, rows, cursor, next_line: line };
  },
});

/** The search copies of a session's marked messages, a page of marks at a time. */
async function markedCopies(ctx: any, conversationId: Id<"conversations">, cursor?: string) {
  const marks = await ctx.db.query("stored_redactions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).paginate({ cursor: cursor ?? null, numItems: 200 });
  const ids = [...new Set(marks.page.filter((m: any) => m.table === "messages").map((m: any) => m.row_id))];
  const copies = await Promise.all(ids.map((id) => ctx.db.query("message_search_recent").withIndex("by_message_id", (q: any) => q.eq("message_id", id)).first()));
  return { ...marks, page: copies.filter(Boolean) };
}

/** One page of the rows of `table` that hold the session's text (lib/storedText.ts), found through its `link`th tie to the session. A `busy` text is still at work, so not to be marked. `others`: rows left unread because they are another person's. */
export const copyPage = query({
  args: { api_token: v.string(), session: v.string(), table: v.union(...COPY_TABLES.map((t) => v.literal(t))), link: v.optional(v.number()), cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const own = await ownSession(ctx, args.api_token, args.session);
    if ("error" in own) return { error: own.error };
    const table = args.table;
    const link = linksOf(table)[args.link ?? 0];
    if (!link) return { error: `${table} has no link ${args.link}` };
    const page = table === "conversations"
      ? { page: [own.conversation], isDone: true, continueCursor: "" }
      : table === "message_search_recent"
      ? await markedCopies(ctx, own.conversation._id, args.cursor)
      : await (ctx.db.query(table) as any)
          .withIndex(link.index, (q: any) => q.eq(link.field, own.conversation._id))
          .paginate({ cursor: args.cursor ?? null, numItems: 200, maximumBytesRead: READ_STEP_BYTES });
    const mine = page.page.filter((row: any) => mayRead(table, row, own.userId));
    const rows = mine
      .map((row: any) => ({ id: row._id as string, texts: textsOf(table, row).map((t) => (inUse(table, row, t.path) ? { ...t, busy: true } : t)) }))
      .filter((row: any) => row.texts.length);
    return { rows, others: page.page.length - mine.length, cursor: page.isDone ? undefined : (page.continueCursor as string) };
  },
});

/**
 * Put the marker over each span and record it. A text that changed since it
 * was read (its hash differs) is left alone and counted in `stale`: read it
 * again. The rest of the row stays as it was.
 */
export const mark = mutation({
  args: {
    api_token: v.string(),
    session: v.string(),
    edits: v.array(v.object({
      table: tableValidator,
      id: v.string(),
      line: v.optional(v.number()),
      path: pathValidator,
      hash: v.string(),
      spans: v.array(v.object({ start: v.number(), end: v.number(), name: v.string() })),
    })),
  },
  handler: async (ctx, args) => {
    const own = await ownSession(ctx, args.api_token, args.session);
    if ("error" in own) return { error: own.error };
    if (args.edits.length > MAX_EDITS) return { error: `At most ${MAX_EDITS} texts a call` };
    const { userId, conversation } = own;
    const now = Date.now();
    const textsIn = await messageTexts(ctx, conversation);
    const byRow = new Map<string, typeof args.edits>();
    for (const e of args.edits) byRow.set(`${e.table}:${e.id}`, [...(byRow.get(`${e.table}:${e.id}`) ?? []), e]);

    let changed = 0;
    let stale = 0;
    let revision = conversation.transcript_revision ?? 0;
    for (const edits of byRow.values()) {
      const table = edits[0].table as StoredTable;
      const id = ctx.db.normalizeId(table, edits[0].id);
      const row: any = id && (await ctx.db.get(id));
      if (!row || reportOnly(table) || row[sessionField(table)] !== conversation._id || !mayRead(table, row, userId)) {
        stale += edits.length;
        continue;
      }
      const texts = new Map((table === "messages" ? textsIn(row) : textsOf(table, row)).map((t) => [JSON.stringify(t.path), t.text]));
      const changes: { path: TextPath; text: string }[] = [];
      for (const e of edits) {
        const key = JSON.stringify(e.path);
        const text = texts.get(key);
        const marked = text !== undefined && !inUse(table, row, e.path) && (await sha256Hex(text)) === e.hash ? markSpans(text, e.spans) : null;
        if (marked === null || marked === text) {
          stale++;
          continue;
        }
        texts.delete(key); // one edit a text: a second would have been read before the first
        changes.push({ path: e.path, text: marked });
        const was = table === "messages" ? await replacedBy(row, e.path, text!, e.spans) : undefined;
        const counts = new Map<string, number>();
        for (const s of e.spans) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
        for (const [item, count] of counts) {
          await ctx.db.insert("stored_redactions", {
            user_id: userId, conversation_id: conversation._id, item, table, row_id: edits[0].id, path: e.path.join("."), line: e.line, count, at: now, was,
          });
        }
      }
      if (!changes.length) continue;
      changed += changes.length;
      const patch = withTexts(row, changes);
      if (table !== "messages") {
        await ctx.db.patch(row._id, patch);
        continue;
      }
      // Open windows refetch a row behind their tail when its revision moves (ownerAttribution.ts).
      await ctx.db.patch(row._id as Id<"messages">, { ...patch, ...navPromptPatch(row, patch), transcript_revision: ++revision });
      if (patch.thinking !== undefined) {
        // A hosted turn's signature covers the exact thinking (hostedReplay.ts).
        const signed = await ctx.db.query("message_thinking").withIndex("by_conversation_message", (q) => q.eq("conversation_id", conversation._id).eq("message_id", row._id)).first();
        if (signed) await ctx.db.delete(signed._id);
      }
      if (patch.content !== undefined) {
        const mirror = await ctx.db.query("message_search_recent").withIndex("by_message_id", (q) => q.eq("message_id", row._id)).first();
        if (mirror) await ctx.db.patch(mirror._id, { content: mirroredContent(patch.content as string) ?? "" });
      }
    }
    if (revision !== (conversation.transcript_revision ?? 0)) await ctx.db.patch(conversation._id, { transcript_revision: revision });
    return { changed, stale };
  },
});

/** What was marked in the caller's sessions, newest first: item, session, line and time. */
export const history = query({
  args: { api_token: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized: run `cast auth` on this machine" };
    const rows = await ctx.db.query("stored_redactions").withIndex("by_user_at", (q) => q.eq("user_id", userId)).order("desc").take(Math.min(args.limit ?? 1_000, 5_000));
    return { rows: rows.map(({ was: _was, ...r }) => r) };
  },
});
