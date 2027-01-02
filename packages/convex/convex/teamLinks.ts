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
import { sha256Hex } from "./lib/hash";
import { claimShareToken } from "./lib/shareToken";
import { policyWorkspaceOf, teamPolicyRefusal } from "./lib/teamPolicyGuard";

export const TEAM_LINKS_BATCH = 25;
/** Marks this tool's own changes in the audit, apart from a press by the same person. */
const VIA = "team-links";
const team = { team_id: v.id("teams"), since: v.optional(v.number()) };
type Team = { team_id: Id<"teams">; since?: number };
const inLimit = (rows: unknown[]) => { if (rows.length > TEAM_LINKS_BATCH) throw new Error(`At most ${TEAM_LINKS_BATCH} sessions a batch`); };

type Reads = Pick<QueryCtx, "db">;

/** Why a session is left as it is, or null when its link goes off. */
async function left(ctx: Reads, row: Doc<"conversations"> | null, { team_id, since }: Team): Promise<string | null> {
  if (!row) return "gone";
  if (row.team_id !== team_id) return "another_team";
  if (!row.share_token) return "already_off";
  if (row.profile_pinned_at) return "on_public_profile";
  if (since === undefined) return null;
  const events = await ctx.db.query("authority_events").withIndex("by_conversation_created", (q) => q.eq("conversation_id", row._id).gte("created_at", since)).collect();
  return events.some((e) => e.kind === "share_link_minted" && e.share_table === "conversations") ? "turned_on_since" : null;
}

/** A link as the kept list has it. */
const link = v.object({ id: v.id("conversations"), token: v.string() });

/** Why a link from the list stays off, or null when it goes on again: only while this tool's turning it off is the last thing that happened to who can read the session. */
async function staysOff(ctx: Reads, id: Id<"conversations">, token: string, team_id: Id<"teams">): Promise<string | null> {
  const row = await ctx.db.get(id);
  if (!row) return "gone";
  if (row.team_id !== team_id) return "another_team";
  if (row.share_token) return "already_on";
  for await (const e of ctx.db.query("authority_events").withIndex("by_conversation_created", (q) => q.eq("conversation_id", id)).order("desc")) {
    if (e.kind !== "conversation_visibility_changed" && e.share_table !== "conversations") continue;
    if (e.kind !== "share_link_revoked" || e.detail.via !== VIA || e.share_token_hash !== (await sha256Hex(token))) return "changed_since";
    const taken = await ctx.db.query("conversations").withIndex("by_share_token", (q) => q.eq("share_token", token)).first();
    if (taken) return "address_in_use";
    return (await teamPolicyRefusal(ctx, { workspace: policyWorkspaceOf("conversations", row) }, "public_sharing_disabled")) ? "team_bars_public_links" : null;
  }
  return "changed_since";
}

/** One page of the team's sessions with a link on. A session can come back on a later page. */
export const find = internalQuery({
  args: { ...team, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("conversations").withIndex("by_share_token", (q) => q.gt("share_token", "")).paginate({ cursor: args.cursor, numItems: 100 });
    return { ids: page.page.filter((c) => c.team_id === args.team_id).map((c) => c._id), cursor: page.isDone ? null : page.continueCursor };
  },
});

/** What turnOff would make of these. A link that would go off comes with its token, for the list kept before the write. */
export const lookOff = internalQuery({
  args: { ...team, ids: v.array(v.id("conversations")) },
  handler: async (ctx, args) => {
    inLimit(args.ids);
    return Promise.all(args.ids.map(async (id) => {
      const row = await ctx.db.get(id);
      const why = await left(ctx, row, args);
      return why ? { id, result: why } : { id, result: "would", token: row!.share_token! };
    }));
  },
});

/** Turn these off, each only while its link is still the one on the list. */
export const turnOff = internalMutation({
  args: { ...team, by: v.id("users"), ids: v.array(v.id("conversations")), hashes: v.array(v.string()) },
  handler: async (ctx, args) => {
    inLimit(args.ids);
    const out: { id: string; result: string; at?: number }[] = [];
    for (const [i, id] of args.ids.entries()) {
      const row = await ctx.db.get(id);
      const why = (await left(ctx, row, args)) ?? ((await sha256Hex(row!.share_token!)) === args.hashes[i] ? null : "changed_since");
      if (why || !row) { out.push({ id, result: why ?? "gone" }); continue; }
      await claimShareToken(ctx, "conversations", row, null, args.by, undefined, VIA);
      if ((await ctx.db.get(id))?.share_token) throw new Error("A link was still on after it was turned off");
      out.push({ id, result: "done", at: Date.now() });
    }
    return out;
  },
});

/** What turnBackOn would make of these. */
export const lookOn = internalQuery({
  args: { team_id: v.id("teams"), links: v.array(link) },
  handler: async (ctx, args) => {
    inLimit(args.links);
    return Promise.all(args.links.map(async ({ id, token }) => ({ id, result: (await staysOff(ctx, id, token, args.team_id)) ?? "would" })));
  },
});

/** Turn links from that list on again, at their old address. */
export const turnBackOn = internalMutation({
  args: { team_id: v.id("teams"), by: v.id("users"), links: v.array(link) },
  handler: async (ctx, args) => {
    inLimit(args.links);
    const out: { id: string; result: string; at?: number }[] = [];
    for (const { id, token } of args.links) {
      const why = await staysOff(ctx, id, token, args.team_id);
      if (why) { out.push({ id, result: why }); continue; }
      await claimShareToken(ctx, "conversations", (await ctx.db.get(id))!, token, args.by, undefined, VIA);
      out.push({ id, result: "done", at: Date.now() });
    }
    return out;
  },
});
