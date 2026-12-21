// The published pages of one conversation: every page its session published
// (artifacts.session_conversation_id) and every page a message in the thread
// links to (conversation_pages, filled at ingest). The header gallery on web
// and phone lists them, so the list never depends on which part of the
// transcript is loaded.
import { parsePublishedPageUrl } from "@codecast/shared/entities";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../functions";

/** Every published page a piece of text links to, by slug, first mention
 *  first: what makes a page part of a conversation. */
export function publishedPageSlugsIn(text: string | undefined | null): string[] {
  if (!text || (!text.includes("/a/") && !text.includes("a.codecast.sh"))) return [];
  const slugs: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>()[\]{}"'`|]+/g)) {
    const slug = parsePublishedPageUrl(m[0].replace(/[.,;:!?*_~]+$/, ""))?.slug;
    if (slug && !slugs.includes(slug)) slugs.push(slug);
  }
  return slugs;
}

/** Index every published page a message links to into conversation_pages. A
 *  slug that names no page (an example URL, a typo) is skipped; a page keeps
 *  the first message that linked it. */
export async function materializeConversationPages(
  ctx: MutationCtx,
  conversationId: Id<"conversations">,
  messageId: Id<"messages">,
  timestamp: number,
  content: string | undefined,
): Promise<void> {
  for (const slug of publishedPageSlugsIn(content)) {
    const existing = await ctx.db
      .query("conversation_pages")
      .withIndex("by_conversation_slug", (q) => q.eq("conversation_id", conversationId).eq("slug", slug))
      .first();
    if (existing) continue;
    const page = await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", slug)).first();
    if (!page) continue;
    await ctx.db.insert("conversation_pages", { conversation_id: conversationId, slug, message_id: messageId, timestamp });
  }
}

/** The conversation's pages, oldest first, each placed at the earliest moment
 *  it was published here or linked here. The caller checks read access. */
export async function listConversationPages(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
  limit: number,
): Promise<Array<{ slug: string; created_at: number }>> {
  const [published, linked] = await Promise.all([
    ctx.db
      .query("artifacts")
      .withIndex("by_session_conversation", (q) => q.eq("session_conversation_id", conversationId))
      .take(limit),
    ctx.db
      .query("conversation_pages")
      .withIndex("by_conversation_slug", (q) => q.eq("conversation_id", conversationId))
      .take(limit),
  ]);
  const firstSeen = new Map(published.map((r) => [r.slug, r.created_at] as const));
  // A linked page counts while it exists: a deleted page drops off the list.
  const live = await Promise.all(linked.map(async (r) =>
    firstSeen.has(r.slug) || (await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", r.slug)).first())));
  linked.forEach((r, i) => {
    if (live[i]) firstSeen.set(r.slug, Math.min(r.timestamp, firstSeen.get(r.slug) ?? Infinity));
  });
  return [...firstSeen].map(([slug, created_at]) => ({ slug, created_at })).sort((a, b) => a.created_at - b.created_at);
}
