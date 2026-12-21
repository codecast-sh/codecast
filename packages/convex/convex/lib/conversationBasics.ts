// Small pure helpers conversations.ts uses for share links, titles from
// session slugs, telling a real message from an empty one, and naming the
// people in a conversation to whoever is reading it.
//
// The naming helpers live here, and not in lib/personLabel.ts, because this
// module is already in conversations.ts's static closure and that entry sits
// at its budget (entryClosure.test.ts): a new import would break it.

import type { Id } from "../_generated/dataModel";
import type { AccessLevel } from "../privacy";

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

type Named = { name?: string | null; email?: string | null; github_username?: string | null } | null | undefined;

/** A person as somebody outside the team sees them, or null when they have
 *  shown no name: a name they chose, then their GitHub username. Never any
 *  part of the address. Same rule as personLabel.publicPersonLabel
 *  (publicViews.noEmail.test.ts keeps the two equal). */
export function publicPersonName(user: Named): string | null {
  return user?.name?.trim() || user?.github_username || null;
}

/** The neutral word a public view uses for a person who has shown no name. */
export const NEUTRAL_PERSON = "A teammate";

/** publicPersonName, with the neutral word when there is none. */
export function publicPersonLabel(user: Named): string {
  return publicPersonName(user) ?? NEUTRAL_PERSON;
}


/** A person's name as a reader of this access level sees it. */
export function personNameForAccess(user: Named, access: AccessLevel | undefined): string {
  if (access === "owner" || access === "team") return user?.name || user?.email?.split("@")[0] || "Unknown";
  return publicPersonLabel(user);
}

/** The session author as the viewer may see them. A share-link viewer gets the
 *  name the person chose to show and the avatar, never the email or its local
 *  part. */
export function conversationAuthorForAccess(
  user: { name?: string | null; email?: string | null; github_username?: string | null; image?: string | null; github_avatar_url?: string | null } | null,
  access: AccessLevel,
) {
  if (!user) return null;
  const avatar_url = user.image || user.github_avatar_url || null;
  if (access === "owner" || access === "team") return { name: user.name, email: user.email, avatar_url };
  return { name: publicPersonLabel(user), avatar_url };
}

// A user turn delivered by a teammate (web or `cast send` into someone else's
// session) carries from_user_id, the sender, stamped when the echo is matched
// to its pending row. Attach that sender's display identity so the UI renders
// the turn as them instead of the conversation owner. Owner turns stay bare,
// so the payload only grows for the rare cross-user message.
export async function attachSenderIdentities<T extends { role?: string; from_user_id?: Id<"users"> }>(
  ctx: { db: { get: (id: Id<"users">) => Promise<any> } },
  ownerUserId: Id<"users">,
  messages: T[],
  access: AccessLevel,
): Promise<T[]> {
  const senderIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "user" && m.from_user_id && m.from_user_id.toString() !== ownerUserId.toString()) {
      senderIds.add(m.from_user_id.toString());
    }
  }
  if (senderIds.size === 0) return messages;
  const senders = new Map<string, { name: string; avatar_url: string | null }>();
  for (const id of senderIds) {
    const u = await ctx.db.get(id as Id<"users">);
    if (u) {
      senders.set(id, {
        name: personNameForAccess(u, access),
        avatar_url: u.image || u.github_avatar_url || null,
      });
    }
  }
  return messages.map((m) => {
    const sender = m.from_user_id ? senders.get(m.from_user_id.toString()) : undefined;
    return sender ? { ...m, sender_name: sender.name, sender_avatar_url: sender.avatar_url } : m;
  });
}
