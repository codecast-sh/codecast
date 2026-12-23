// A daemon sends a transcript again after a file rotation, a lost cursor or a
// reconciliation, from a file that still holds what `vault scrub` marked
// (storedRedaction.ts). Each marked text of a stored message is put over the
// incoming one before the writer reads it, so neither the message nor anything
// derived from it (previews, loop state, file changes) gets the text back.
import type { Id } from "../_generated/dataModel";
import { textsOf, withTexts, type TextPath } from "./storedText";

const pathOf = (joined: string): TextPath => joined.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p));
const idOf = (part: any) => part?.tool_use_id ?? part?.id;

export async function keepMarks<M extends { message_uuid?: string }>(ctx: any, conversationId: Id<"conversations">, messages: M[]): Promise<M[]> {
  const marked = await ctx.db.query("stored_redactions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).first();
  if (!marked) return messages;
  return await Promise.all(messages.map(async (msg) => {
    if (!msg.message_uuid) return msg;
    const stored = await ctx.db.query("messages").withIndex("by_conversation_uuid", (q: any) => q.eq("conversation_id", conversationId).eq("message_uuid", msg.message_uuid)).first();
    if (!stored) return msg;
    const marks = await ctx.db.query("stored_redactions").withIndex("by_row", (q: any) => q.eq("row_id", stored._id)).collect();
    if (!marks.length) return msg;
    const kept = new Map(textsOf("messages", stored).map((t) => [t.path.join("."), t.text]));
    const incoming = new Set(textsOf("messages", msg).map((t) => t.path.join(".")));
    const changes: { path: TextPath; text: string }[] = [];
    for (const joined of new Set<string>(marks.map((m: any) => m.path))) {
      const text = kept.get(joined);
      const path = pathOf(joined);
      const [field, index] = path as [string, number];
      // A call or result is the same one by its id, wherever it now stands in the list.
      const id = path.length > 1 ? idOf(stored[field]?.[index]) : undefined;
      if (id !== undefined) path[1] = ((msg as any)[field] ?? []).findIndex((part: any) => idOf(part) === id);
      if (text !== undefined && incoming.has(path.join("."))) changes.push({ path, text });
    }
    return { ...msg, ...withTexts(msg, changes) };
  }));
}
