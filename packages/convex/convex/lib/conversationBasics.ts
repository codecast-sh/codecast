// Small pure helpers conversations.ts uses for share links, titles from
// session slugs, telling a real message from an empty one, and naming the
// people in a conversation to whoever is reading it.
//
// The naming helpers themselves live in sendAttribution.ts, which every entry
// that queues a send already loads, so the naming rule needs no file of its own
// (entryClosure.test.ts holds those entries to a budget). They are re-exported
// here for the modules that read people's names.

import type { Id } from "../_generated/dataModel";
import type { AccessLevel } from "../privacy";
import { personNameForAccess, publicPersonLabel } from "../sendAttribution";

export { NEUTRAL_PERSON, personNameForAccess, publicPersonLabel, publicPersonName } from "../sendAttribution";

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
export async function attachSenderIdentities<T extends { role?: string; from_user_id?: Id<"users">; content?: string | null }>(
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
  const senders = new Map<string, { name: string; avatar_url: string | null; written: string }>();
  for (const id of senderIds) {
    const u = await ctx.db.get(id as Id<"users">);
    if (u) {
      senders.set(id, {
        name: personNameForAccess(u, access),
        avatar_url: u.image || u.github_avatar_url || null,
        written: (u.name || u.github_username || u.email?.split("@")[0] || "").replace(/"/g, "'"),
      });
    }
  }
  const inTeam = access === "owner" || access === "team";
  return messages.map((m) => {
    const sender = m.from_user_id ? senders.get(m.from_user_id.toString()) : undefined;
    if (!sender) return m;
    const out = { ...m, sender_name: sender.name, sender_avatar_url: sender.avatar_url };
    // A cross-user send is stored as <user-message from="NAME">, with the name
    // the team sees (which can be the part of the address before the @). A
    // share-link viewer reads the transcript text itself, so the name the
    // wrapper carries becomes the one the viewer is shown. The stored text is
    // untouched, and the owner and the team still read it as written.
    if (!inTeam && sender.written && typeof m.content === "string") {
      const shown = sender.name.replace(/"/g, "'");
      out.content = m.content.replace(USER_FROM_RE, (all, open: string, from: string) => (from === sender.written ? open + shown + '"' : all));
    }
    return out;
  });
}

const USER_FROM_RE = /(<user-message\s+from=")([^"]*)"/g;
