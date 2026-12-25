// A team's session links, many at a time: turned off when someone who may
// decide for the team asked for it, and turned back on from the list that run
// kept. Run by hand through scripts/team-links.ts. A session on a public
// profile is shared on purpose and is left as it is, and so are a link turned
// on after `since` and links to single messages. Every row is checked again in the transaction that writes
// it, and leaves an audit row naming the person who decided (`by`).
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { claimShareToken } from "./lib/shareToken";

export const TEAM_LINKS_BATCH = 25;
const team = { team_id: v.id("teams"), since: v.optional(v.number()) };
type Team = { team_id: Id<"teams">; since?: number };
const inLimit = (rows: unknown[]) => { if (rows.length > TEAM_LINKS_BATCH) throw new Error(`At most ${TEAM_LINKS_BATCH} sessions a batch`); };

/** Why a session is left as it is, or null when its link goes off. */
async function left(ctx: Pick<QueryCtx, "db">, row: Doc<"conversations"> | null, { team_id, since }: Team): Promise<string | null> {
  if (!row) return "gone";
  if (row.team_id !== team_id) return "another_team";
  if (!row.share_token) return "already_off";
  if (row.profile_pinned_at) return "on_public_profile";
  if (since === undefined) return null;
  const events = await ctx.db.query("authority_events").withIndex("by_conversation_created", (q) => q.eq("conversation_id", row._id).gte("created_at", since)).collect();
  return events.some((e) => e.kind === "share_link_minted" && e.share_table === "conversations") ? "turned_on_since" : null;
}

/** One page of the team's sessions with a link on. A session can come back on a later page. */
export const find = internalQuery({
  args: { ...team, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("conversations").withIndex("by_share_token", (q) => q.gt("share_token", "")).paginate({ cursor: args.cursor, numItems: 100 });
    const ids: Id<"conversations">[] = [], left_out: { id: string; result: string }[] = [];
    for (const row of page.page.filter((c) => c.team_id === args.team_id)) {
      const result = await left(ctx, row, args);
      if (result) left_out.push({ id: row._id, result });
      else ids.push(row._id);
    }
    return { ids, left_out, cursor: page.isDone ? null : page.continueCursor };
  },
});

/** Turn these off. The answer carries each link's token, for the list that can turn it on again. */
export const turnOff = internalMutation({
  args: { ...team, by: v.id("users"), ids: v.array(v.id("conversations")) },
  handler: async (ctx, args) => {
    inLimit(args.ids);
    const out: { id: string; result: string; token?: string; at?: number }[] = [];
    for (const id of args.ids) {
      const row = await ctx.db.get(id);
      const why = await left(ctx, row, args);
      if (why || !row) { out.push({ id, result: why ?? "gone" }); continue; }
      const token = row.share_token!;
      await claimShareToken(ctx, "conversations", row, null, args.by);
      if ((await ctx.db.get(id))?.share_token) throw new Error("A link was still on after it was turned off");
      out.push({ id, result: "done", token, at: Date.now() });
    }
    return out;
  },
});

/** Turn links from that list on again, at their old address. One whose owner has made a new link since keeps the new one. */
export const turnBackOn = internalMutation({
  args: { team_id: v.id("teams"), by: v.id("users"), links: v.array(v.object({ id: v.id("conversations"), token: v.string() })) },
  handler: async (ctx, args) => {
    inLimit(args.links);
    const out: { id: string; result: string; at?: number }[] = [];
    for (const { id, token } of args.links) {
      const row = await ctx.db.get(id);
      const why = !row ? "gone" : row.team_id !== args.team_id ? "another_team" : row.share_token ? "already_on" : null;
      if (why || !row) { out.push({ id, result: why ?? "gone" }); continue; }
      await claimShareToken(ctx, "conversations", row, token, args.by);
      out.push({ id, result: "done", at: Date.now() });
    }
    return out;
  },
});
