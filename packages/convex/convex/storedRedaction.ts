// Reads a session's stored text for the Vault search
// (packages/convex/scripts/vault-scrub.ts). The daemon redacts a transcript
// before it syncs; this finds text that synced while it had no Vault list. The
// caller compares the text with its values, by the daemon's own matcher.
// Queries only, over the caller's own sessions: nothing here can write.
import { v } from "convex/values";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { streamMessageRows } from "./conversations";
import { isNonEmptyMessage } from "./lib/conversationBasics";
import { READ_STEP_BYTES, scanCursorValidator } from "./lib/conversationRead";
import { COPY_TABLES, linksOf, mayRead, textsOf, type TextPath } from "./lib/storedText";

async function ownSession(ctx: any, apiToken: string, ref: string) {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) return { error: "Unauthorized: run `cast auth` on this machine" };
  const conversation = (await findConversationByAnyRef(ctx, ref, userId)) as Doc<"conversations"> | null;
  if (!conversation) return { error: `No session of yours matches ${ref}` };
  return { userId, conversation };
}

/** One step through a session's messages from the first, each with the line `cast read` gives it; texts only of those since `since`. */
export const messagePage = query({
  args: { api_token: v.string(), session: v.string(), since: v.optional(v.number()), after: v.optional(scanCursorValidator), next_line: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const own = await ownSession(ctx, args.api_token, args.session);
    if ("error" in own) return { error: own.error };
    const { conversation } = own;
    let line = args.next_line ?? 1;
    const rows: { id: string; line?: number; timestamp: number; texts: { path: TextPath; text: string }[] }[] = [];
    const cursor = await streamMessageRows(ctx, conversation._id, args.after, "asc", (m) => {
      const at = isNonEmptyMessage(m) ? line++ : undefined;
      if (m.timestamp < (args.since ?? 0)) return;
      const texts = textsOf("messages", m);
      if (texts.length) rows.push({ id: m._id, line: at, timestamp: m.timestamp, texts });
      return rows.length >= 1_000;
    });
    return { conversation_id: conversation._id as string, short_id: conversation.short_id, rows, cursor, next_line: line };
  },
});

/** Whether a session's share link is on, and a page's count of the people who opened one signed in (nobody records the rest), never who. */
export const linkPage = query({
  args: { api_token: v.string(), session: v.string(), cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const own = await ownSession(ctx, args.api_token, args.session);
    if ("error" in own) return { error: own.error };
    const page = await ctx.db.query("share_redemptions").withIndex("by_conversation_user", (q) => q.eq("conversation_id", own.conversation._id)).paginate({ cursor: args.cursor ?? null, numItems: 1_000 });
    return { on: !!own.conversation.share_token, opened: page.page.length, cursor: page.isDone ? undefined : (page.continueCursor as string) };
  },
});

/** One page of the rows of `table` that hold the session's text (lib/storedText.ts), found through its `link`th tie to the session. `others`: rows left unread because they are another person's. */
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
      : await (ctx.db.query(table) as any)
          .withIndex(link.index, (q: any) => q.eq(link.field, own.conversation._id))
          .paginate({ cursor: args.cursor ?? null, numItems: 200, maximumBytesRead: READ_STEP_BYTES });
    const mine = page.page.filter((row: any) => mayRead(table, row, own.userId));
    const rows = mine.map((row: any) => ({ id: row._id as string, texts: textsOf(table, row) })).filter((row: any) => row.texts.length);
    return { rows, others: page.page.length - mine.length, cursor: page.isDone ? undefined : (page.continueCursor as string) };
  },
});
