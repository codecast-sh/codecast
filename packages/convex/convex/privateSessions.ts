// `cast private --list`, page by page, and `cast private --check`: who can open one session.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { ambiguousCallerRef, distinctShortRef, findConversationByAnyRef } from "./conversationSessionLookup";
import { query, type QueryCtx } from "./functions";
import { privateSessionRows, privateSessionsOf } from "./lib/conversationBasics";
import { openLinks } from "./messageLinks";
import { getAuthenticatedUserId } from "./permissions";
import { isTeamMember, teamReadLevel } from "./privacy";
import { listSessionOwnerIds, listSessionTeamOwnerIds } from "./sessionOwners";

const PAGE_ROWS = 100;
const PAGE_BYTES = 4 * 1024 * 1024;

async function caller(ctx: QueryCtx, api_token: string): Promise<Id<"users">> {
  const userId = await getAuthenticatedUserId(ctx, api_token);
  if (!userId) throw new Error("Unauthorized: valid API token required");
  return userId;
}

/** One page of the caller's private sessions, newest first. The list is whole once `done`. */
export const page = query({
  args: { api_token: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const userId = await caller(ctx, args.api_token);
    const got = await privateSessionsOf(ctx.db, userId).paginate({ numItems: PAGE_ROWS, cursor: args.cursor, maximumBytesRead: PAGE_BYTES });
    return { sessions: await privateSessionRows(ctx.db, got.page), cursor: got.continueCursor, done: got.isDone };
  },
});

/** People besides the caller who were let into the session by name: its other owners, and teammates it was opened to. */
async function peopleLetIn(ctx: QueryCtx, conv: { _id: Id<"conversations">; team_id?: Id<"teams">; owner_user_id?: Id<"users"> }, me: Id<"users">): Promise<number> {
  const people = new Set((await listSessionOwnerIds(ctx, conv._id)).map(String));
  if (conv.owner_user_id) people.add(String(conv.owner_user_id));
  const teamId = conv.team_id;
  if (teamId) {
    // A grant holds only while its reader is on the session's team (privacy.ts hasMentionReadGrant).
    const grants = await ctx.db.query("conversation_read_grants").withIndex("by_conversation_user", (q) => q.eq("conversation_id", conv._id)).collect();
    for (const g of grants) if (await isTeamMember(ctx, g.user_id, teamId)) people.add(String(g.user_id));
  }
  people.delete(String(me));
  return people.size;
}

/** Who can open one of the caller's sessions, read from the session itself: null when `session` names none of theirs, `ambiguous` why it could be several. */
export const check = query({
  args: { api_token: v.string(), session: v.string() },
  handler: async (ctx, args) => {
    const userId = await caller(ctx, args.api_token);
    const ambiguous = await ambiguousCallerRef(ctx, args.session, (c) => String(c.user_id) === String(userId));
    if (ambiguous) return { ambiguous };
    const conv = await findConversationByAnyRef(ctx, args.session, userId);
    if (!conv) return null;
    const [row] = await privateSessionRows(ctx.db, [conv]);
    const teamOwned = (await listSessionTeamOwnerIds(ctx, conv._id)).length > 0;
    const team = teamOwned ? "content" as const : await teamReadLevel(ctx, conv);
    return {
      ref: await distinctShortRef(ctx, conv),
      session_id: row.session_id,
      title: row.title,
      /** Marked private: what the list holds. */
      marked: conv.is_private === true,
      /** What the team sees of it. */
      team,
      /** Anyone holding its share link can open it. */
      link: !!conv.share_token,
      /** Links to some of its messages that still open, for anyone holding one. */
      message_links: (await openLinks(ctx, conv)).length,
      people: await peopleLetIn(ctx, conv, userId),
    };
  },
});
