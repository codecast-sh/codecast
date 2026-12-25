// Small helpers conversations.ts uses for share links, titles from session
// slugs and first messages, telling a real message from an empty one, and naming the
// people in a conversation to whoever is reading it.
//
// The naming helpers themselves live in sendAttribution.ts, which every entry
// that queues a send already loads, so the naming rule needs no file of its own
// (entryClosure.test.ts holds those entries to a budget). They are re-exported
// here for the modules that read people's names.

import { clipText } from "./wellFormed";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../functions";
import type { AccessLevel } from "../privacy";
import { personNameForAccess, publicPersonLabel, publicTranscriptMessages } from "../sendAttribution";
import { personNamer, type Namer } from "./personNaming";

export { NEUTRAL_PERSON, personNameForAccess, publicPersonLabel, publicPersonName, publicPreviewFields, publicTranscriptMessages, publicTranscriptOf, publicTranscriptText } from "../sendAttribution";

export function generateShareToken(): string {
  return crypto.randomUUID();
}

/** The words an untitled session is listed under: its first message from a person, clipped. */
export async function firstPersonWords(ctx: QueryCtx, conversationId: Id<"conversations">): Promise<string> {
  const messages = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conversationId))
    .order("asc")
    .take(5);
  const text = messages.find((m) => m.role === "user" && !m.tool_results?.length && m.content?.trim())?.content?.trim() ?? "";
  return text.length > 120 ? `${clipText(text, 120)}...` : text;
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
