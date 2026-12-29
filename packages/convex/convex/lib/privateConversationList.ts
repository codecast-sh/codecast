import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { clipText } from "./wellFormed";
import { formatSlugAsTitle } from "./conversationBasics";

/** `cast private --list` prints that there are more when it gets this many. */
export const PRIVATE_LIST_LIMIT = 200;
const OPENING_MESSAGES = 20;
const SCANS_AT_ONCE = 5;

const opening = (text: string | undefined): string => {
  const t = text?.trim() ?? "";
  return t.length > 120 ? `${clipText(t, 120)}...` : t;
};

/** What a person first typed, read one message at a time up to the first hit. */
async function firstTypedText(db: QueryCtx["db"], conv: Doc<"conversations">): Promise<string> {
  let read = 0;
  const messages = db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
    .order("asc");
  for await (const msg of messages) {
    const text = msg.role === "user" && !msg.tool_results?.length ? opening(msg.content) : "";
    if (text) return text;
    if (++read >= OPENING_MESSAGES) break;
  }
  return "";
}

/**
 * A person's newest private conversations, latest activity first. Messages are
 * whole documents, so only a row that carries no name of its own reads any.
 */
export async function privateConversationList(db: QueryCtx["db"], userId: Doc<"users">["_id"]) {
  const conversations = await db
    .query("conversations")
    .withIndex("by_user_private", (q) => q.eq("user_id", userId).eq("is_private", true))
    .order("desc")
    .take(PRIVATE_LIST_LIMIT);

  const nameOf = (c: Doc<"conversations">) => c.title || (c.slug ? formatSlugAsTitle(c.slug) : "") || opening(c.first_prompt);
  const unnamed = conversations.filter((c) => !nameOf(c));
  const typed = new Map<string, string>();
  for (let i = 0; i < unnamed.length; i += SCANS_AT_ONCE) {
    await Promise.all(unnamed.slice(i, i + SCANS_AT_ONCE).map(async (c) => typed.set(c._id, await firstTypedText(db, c))));
  }

  return conversations
    .map((c) => ({
      conversation_id: c._id,
      session_id: c.session_id,
      title: nameOf(c) || typed.get(c._id) || "New Session",
      agent_type: c.agent_type,
      started_at: c.started_at,
      updated_at: c.updated_at,
      message_count: c.message_count,
      project_path: c.project_path,
    }))
    .sort((a, b) => b.updated_at - a.updated_at);
}
