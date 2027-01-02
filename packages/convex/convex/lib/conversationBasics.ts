// Small helpers conversations.ts uses for share links, titles from session
// slugs, telling a real message from an empty one, naming the people in a
// conversation to whoever is reading it, and listing a person's private ones.
//
// The naming helpers themselves live in sendAttribution.ts, which every entry
// that queues a send already loads, so the naming rule needs no file of its own
// (entryClosure.test.ts holds those entries to a budget). They are re-exported
// here for the modules that read people's names.

import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { AccessLevel } from "../privacy";
import { personNameForAccess, publicPersonLabel, publicTranscriptMessages } from "../sendAttribution";
import { finderWithin, rowsWithin } from "./commitRows";
import { personNamer, type Namer } from "./personNaming";
import { clipText } from "./wellFormed";

export { NEUTRAL_PERSON, personNameForAccess, publicPersonLabel, publicPersonName, publicPreviewFields, publicTranscriptMessages, publicTranscriptOf, publicTranscriptText } from "../sendAttribution";

export function generateShareToken(): string {
  return crypto.randomUUID();
}

export function formatSlugAsTitle(slug: string): string {
  return slug
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

type MessageLike = {
  content?: string | null;
  tool_calls?: unknown[] | null;
  tool_results?: unknown[] | null;
};

export function isNonEmptyMessage(m: MessageLike): boolean {
  const hasContent = m.content && m.content.trim();
  const hasToolCalls = m.tool_calls && m.tool_calls.length > 0;
  const hasToolResults = m.tool_results && m.tool_results.length > 0;
  return !!(hasContent || hasToolCalls || hasToolResults);
}

/** The session author as the viewer may see them. A share-link viewer gets the
 *  name the person chose to show and the avatar, never the email or its local
 *  part. */
export async function conversationAuthorForAccess(
  user: { _id?: unknown; name?: string | null; email?: string | null; github_username?: string | null; hide_email?: boolean | null; image?: string | null; github_avatar_url?: string | null } | null,
  access: AccessLevel,
  namer: Namer,
) {
  if (!user) return null;
  const avatar_url = user.image || user.github_avatar_url || null;
  if (access === "owner" || access === "team") {
    // owner or team access is on the conversation, so the namer proves this reader shares a team with its author
    return { name: await namer.name(user), email: await namer.address(user), avatar_url };
  }
  return { name: publicPersonLabel(user), avatar_url };
}

type TranscriptMessage = { role?: string; from_user_id?: Id<"users">; content?: string | null };

// A user turn delivered by a teammate (web or `cast send` into someone else's
// session) carries from_user_id, the sender, stamped when the echo is matched
// to its pending row. Attach that sender's display identity so the UI renders
// the turn as them instead of the conversation owner. Owner turns stay bare,
// so the payload only grows for the rare cross-user message.
//
// A share-link viewer also reads the transcript text itself, where the sender
// wrapper carries the name stored at send time (see publicTranscriptText): the
// copy they get names each person as they show themselves today. The stored
// text is untouched, and the owner and the team read it as written.
export async function attachSenderIdentities<T extends TranscriptMessage>(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; user_id: Id<"users">; team_id?: Id<"teams"> | null },
  allMessages: T[],
  access: AccessLevel,
  viewerId?: unknown,
): Promise<T[]> {
  const ownerUserId = conversation.user_id;
  const messages = await publicTranscriptMessages(ctx, conversation, access, allMessages);
  const senderIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "user" && m.from_user_id && m.from_user_id.toString() !== ownerUserId.toString()) {
      senderIds.add(m.from_user_id.toString());
    }
  }
  const senders = new Map<string, { name: string; avatar_url: string | null }>();
  const namer = personNamer(ctx, viewerId);
  for (const id of senderIds) {
    const u = await ctx.db.get(id as Id<"users">);
    if (u) senders.set(id, { name: await personNameForAccess(u, access, namer), avatar_url: u.image || u.github_avatar_url || null });
  }
  return messages.map((m) => {
    const sender = m.from_user_id ? senders.get(m.from_user_id.toString()) : undefined;
    return sender ? { ...m, sender_name: sender.name, sender_avatar_url: sender.avatar_url } : m;
  });
}

const OPENING_MESSAGES = 20;
const MIB = 1024 * 1024;
/** What titling one answer's nameless rows reads of the messages table. The rows themselves take up to 6 MiB of the 16 a function may read. */
const TITLE_BYTES = 4 * MIB;

const opening = (text: string | undefined): string => {
  const t = text?.trim() ?? "";
  return t.length > 120 ? `${clipText(t, 120)}...` : t;
};

const typedText = (m: Doc<"messages">): string => (m.role === "user" && !m.tool_results?.length ? opening(m.content) : "");
const nameOf = (c: Doc<"conversations">): string => c.title || (c.slug ? formatSlugAsTitle(c.slug) : "") || opening(c.first_prompt);

/**
 * What `cast private --list` prints of each session, in the order given. Messages are whole documents, so only a
 * session that carries no name of its own reads any, one at a time up to the first a person typed. Past TITLE_BYTES a
 * nameless session keeps the placeholder: the list loses a title, never a session.
 */
export async function privateSessionRows(db: QueryCtx["db"], conversations: Doc<"conversations">[]) {
  const findOpening = finderWithin(TITLE_BYTES, OPENING_MESSAGES);
  const rows = [];
  for (const c of conversations) {
    const name = nameOf(c);
    const typed = name ? null : await findOpening(
      db.query("messages").withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", c._id)).order("asc"),
      (m) => !!typedText(m),
    );
    rows.push({
      conversation_id: c._id,
      session_id: c.session_id,
      title: name || (typed && typedText(typed)) || "New Session",
      agent_type: c.agent_type,
      started_at: c.started_at,
      updated_at: c.updated_at,
      message_count: c.message_count,
      project_path: c.project_path,
    });
  }
  return rows;
}

/** A person's private sessions, newest first. */
export const privateSessionsOf = (db: QueryCtx["db"], userId: Id<"users">) =>
  db.query("conversations").withIndex("by_user_private", (q) => q.eq("user_id", userId).eq("is_private", true)).order("desc");

/** The most the one-answer list holds. */
export const PRIVATE_LIST_LIMIT = 1000;
const PRIVATE_LIST_BYTES = 6 * MIB;

/**
 * Every private session in one answer, latest activity first, for casts older than the paged list
 * (privateSessions.ts). They check with it that a session is private, so it is whole or it is refused.
 */
export async function privateConversationList(db: QueryCtx["db"], userId: Id<"users">) {
  const room = { rows: PRIVATE_LIST_LIMIT + 1, bytes: PRIVATE_LIST_BYTES };
  const conversations = await rowsWithin(privateSessionsOf(db, userId), room);
  if (room.rows <= 0 || room.bytes <= 0) {
    throw new ConvexError("You have more private sessions than this version of cast can list, so it lists none. Run `cast update`, then `cast private --list` again.");
  }
  return (await privateSessionRows(db, conversations)).sort((a, b) => b.updated_at - a.updated_at);
}
