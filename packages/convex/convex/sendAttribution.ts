import type { Id } from "./_generated/dataModel";
import { formatUserMessage, neutralizeFrameTags, restoreFrameTags } from "@codecast/shared/contracts";
import { parseJointMessage } from "@codecast/shared/contracts/jointMessage";
import type { AccessLevel } from "./privacy";

/**
 * A direct send may carry a joint turn ("send together"): the sender's words
 * and the live drafts of others in the session's composer, each part named.
 * The wrapper is the attribution, so it goes out as written only when every
 * part someone else is named on matches that person's draft in the shared
 * composer right now; otherwise the whole body is the sender's, wrapped in
 * their name like any direct send.
 */
export async function jointTurnVouched(ctx: { db: any }, conversationId: Id<"conversations">, senderName: string | undefined, body: string): Promise<boolean> {
  const parts = parseJointMessage(body);
  if (!parts) return false;
  const fresh = await freshComposerDrafts(ctx, conversationId);
  return parts.every((part) => partVouched(fresh, senderName, part));
}

async function freshComposerDrafts(ctx: { db: any }, conversationId: Id<"conversations">): Promise<any[]> {
  const drafts = await ctx.db
    .query("doc_presence")
    .withIndex("by_doc", (q: any) => q.eq("doc_id", `compose:${conversationId}`))
    .collect();
  const live = drafts.filter((p: any) => p.updated_at > Date.now() - 30_000);
  return Promise.all(live.map(async (p: any) => ({ ...p, public_name: publicPersonLabel(await ctx.db.get(p.user_id)) })));
}

// A part names its author the way the composer showed them. A share-link
// guest's presence row reads as their public label (docSync.listPresence), so
// that label (public_name) vouches as well as the name stored on the row; the
// draft text must match either way.
const partVouched = (fresh: any[], senderName: string | undefined, part: { from: string; body: string }): boolean =>
  part.from === senderName
    || fresh.some((p: any) => (p.user_name === part.from || p.public_name === part.from) && (p.draft_text ?? "").trim() === part.body);

const USER_PART_RE = /<user-message\s+from="([^"]*)"[^>]*>([\s\S]*?)<\/user-message>/g;

/**
 * What a person's composer send may carry into the session's queue. The
 * composer is the one rail where the text arrives with no wrapper of ours, so
 * it must not bring a frame of its own: a <session-message> or reminder in it
 * would read to the agent as another sender. A <user-message> part stays only
 * when it is a joint turn or a taken suggestion the server can vouch for (it
 * names the sender, or matches that person's live draft in this composer, as
 * jointTurnVouched rules); every other frame tag is neutralized, which reads
 * the same in the transcript.
 */
export async function composerSendContent(ctx: { db: any }, conversationId: Id<"conversations">, senderUserId: Id<"users">, content: string): Promise<string> {
  if (neutralizeFrameTags(content) === content) return content;
  const sender: any = await ctx.db.get(senderUserId);
  const senderName = sender?.name || sender?.github_username || sender?.email?.split("@")[0] || undefined;
  const fresh = await freshComposerDrafts(ctx, conversationId);
  let out = "";
  let at = 0;
  for (const m of content.matchAll(USER_PART_RE)) {
    const part = { from: restoreFrameTags(m[1].trim()), body: restoreFrameTags(m[2].trim()) };
    out += neutralizeFrameTags(content.slice(at, m.index)) + (partVouched(fresh, senderName, part) ? formatUserMessage(part.from, part.body) : neutralizeFrameTags(m[0]));
    at = m.index! + m[0].length;
  }
  return out + neutralizeFrameTags(content.slice(at));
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

// Who sent each message waiting in a session's queue, named for the reader's
// access level: the team reads the name they know, a share-link viewer reads a
// name the person chose to show and never any part of the address.
export async function pendingAuthors(
  ctx: { db: { get: (id: Id<"users">) => Promise<any> } },
  rows: Array<{ from_user_id: Id<"users"> }>,
  level: AccessLevel | undefined,
): Promise<Map<string, { name: string; image?: string }>> {
  const authors = new Map<string, { name: string; image?: string }>();
  for (const m of rows) {
    const key = m.from_user_id.toString();
    if (authors.has(key)) continue;
    const u = await ctx.db.get(m.from_user_id);
    // The team keeps the queue's own wording: GitHub username before the address, "Someone" last.
    const name = level === "owner" || level === "team"
      ? u?.name || u?.github_username || u?.email?.split("@")[0] || "Someone"
      : publicPersonLabel(u);
    authors.set(key, { name, image: u?.image || u?.github_avatar_url || undefined });
  }
  return authors;
}
