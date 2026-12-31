// The one line a long message from another session, or a trigger's prompt,
// reads as before it is opened. The client asks for the rows it has on screen
// (hooks/useMessageGist); a line already written is returned, and the rest are
// written in one call to the cheap model and kept, so a message is summarized
// once for everyone who can read it. A message with no line in the answer
// keeps showing its first sentence.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { GIST_VERSION, gistSource, needsGist } from "@codecast/shared/contracts/messageGist";
import { action, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { gistMessageId } from "./messageGistsSchema";
import { callModelMetered } from "./lib/anthropic";
import { GIST_BATCH, GIST_RATE, gistRequest, parseGists } from "./lib/messageGist";
import { readerOf } from "./sessionRecaps";

const MODEL_MS = 30_000;
type MessageId = Id<"messages"> | Id<"pending_messages">;
type Gist = { message_id: MessageId; gist: string };
type Read = { written: Gist[]; missing: Array<{ message_id: MessageId; text: string }> };

/** The lines already written for these messages, and the text of those without one. Nothing for a caller who may not read the conversation. */
export const read = internalQuery({
  args: { conversation_id: v.id("conversations"), message_ids: v.array(gistMessageId) },
  handler: async (ctx, args): Promise<Read> => {
    const out: Read = { written: [], missing: [] };
    const reader = await readerOf(ctx, args.conversation_id);
    if (!reader) return out;
    for (const message_id of args.message_ids) {
      const message = await ctx.db.get(message_id);
      if (!message || message.conversation_id !== args.conversation_id) continue;
      const queued = "from_user_id" in message;
      // A message still queued for the session is between its sender and the session's owner.
      if (queued && message.from_user_id !== reader.userId && reader.conversation.user_id !== reader.userId) continue;
      const row = await ctx.db.query("message_gists").withIndex("by_message", (q) => q.eq("message_id", message_id)).first();
      if (row?.version === GIST_VERSION) out.written.push({ message_id, gist: row.gist });
      else if ((queued || (message.role !== "assistant" && !message.is_encrypted)) && message.content && needsGist(gistSource(message.content))) out.missing.push({ message_id, text: message.content });
    }
    return out;
  },
});

export const write = internalMutation({
  args: { conversation_id: v.id("conversations"), gists: v.array(v.object({ message_id: gistMessageId, gist: v.string() })) },
  handler: async (ctx, args) => {
    for (const g of args.gists) {
      // The message may have been deleted, or written by another window, mid-answer.
      if (!(await ctx.db.get(g.message_id))) continue;
      const kept = await ctx.db.query("message_gists").withIndex("by_message", (q) => q.eq("message_id", g.message_id)).first();
      if (kept?.version === GIST_VERSION) continue;
      const line = { gist: g.gist, version: GIST_VERSION, created_at: Date.now() };
      if (kept) await ctx.db.patch(kept._id, line);
      else await ctx.db.insert("message_gists", { conversation_id: args.conversation_id, message_id: g.message_id, ...line });
    }
  },
});

/** The one-line summaries of these messages, writing the ones that do not exist yet. */
export const forMessages = action({
  args: { conversation_id: v.id("conversations"), message_ids: v.array(gistMessageId) },
  handler: async (ctx, args): Promise<Gist[]> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const message_ids = [...new Set(args.message_ids)].slice(0, GIST_BATCH);
    const { written, missing }: Read = await ctx.runQuery((internal as any).messageGists.read, { conversation_id: args.conversation_id, message_ids });
    if (missing.length === 0) return written;
    const { granted } = await ctx.runMutation((internal as any).ipRateLimit.take, { key: `gist:${userId}`, n: missing.length, ...GIST_RATE });
    const asked = missing.slice(0, granted);
    if (asked.length === 0) return written;
    const { reply } = await callModelMetered({
      ...gistRequest(asked.map((m) => m.text)),
      label: "Message gist",
      timeout_ms: MODEL_MS,
      gate: { ctx, scope: { conversationId: args.conversation_id } },
    });
    if (!reply) return written;
    const gists = [...parseGists(reply.text, asked.length)].map(([i, gist]) => ({ message_id: asked[i].message_id, gist }));
    if (gists.length) await ctx.runMutation((internal as any).messageGists.write, { conversation_id: args.conversation_id, gists });
    return [...written, ...gists];
  },
});
