// Turning a person's session links off, or their sessions private, many at a
// time: for a person who asked for it, run by hand through scripts/session-links.ts.
// Every row is checked again in the transaction that writes it, and every
// write is the one the app makes, so each leaves its audit row. turnOff leaves
// links to single messages on: turnOffMessages is their step. makePrivate
// closes them, as the app does, and refuses a session whose own link is on.
import { v } from "convex/values";
import { ACTIVE_AGENT_STATUSES, HEARTBEAT_ALIVE_MS } from "@codecast/shared/contracts";
import { internalMutation, internalQuery } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { writeShareLink } from "./conversations";
import { advanceCommentsAccessRevision } from "./commentViewWrites";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { isTeamOwnedConversation } from "./lib/viewerTriage";
import { messageLinkOpens } from "./lib/shareToken";
import { openLinks, turnOffMessageLinksFor } from "./messageLinks";
import { PRIVATE_LOCK } from "./privacy";

export const SWEEP_BATCH = 25;
const FEW = 10;
const scope = { user_id: v.id("users"), team_id: v.id("teams") };
type Scope = { user_id: Id<"users">; team_id: Id<"teams"> };

/** Why a session is outside the sweep, or null when it is this person's own, in this team, and handed to nobody else. */
function outside(row: Doc<"conversations"> | null, s: Scope): string | null {
  if (!row) return "gone";
  if (row.user_id !== s.user_id) return "another_person";
  if (row.owner_user_id && row.owner_user_id !== s.user_id) return "handed_to_another_person";
  if (row.team_id !== s.team_id) return "another_team";
  return null;
}

/** What a step answers for one session. `links`: the person's message links it closes. What stays open is not told here but read by stillOpen, after the run. */
type Outcome = { id: string; result: string; at?: number; on_profile?: boolean; links?: number; link_on?: boolean; running?: boolean };
type Reads = Pick<QueryCtx, "db">;
type Session = Doc<"conversations">;
type Judged = Omit<Outcome, "id" | "at">;

/** The links to single messages in the session that still open: the person's own, and other people's. */
async function messageLinks(ctx: Reads, row: Session, userId: Id<"users">) {
  const links = (await openLinks(ctx, row)).map((l) => l.share);
  return { mine: links.filter((l) => l.user_id === userId).map((l) => l._id), others: links.filter((l) => l.user_id !== userId).map((l) => l.user_id) };
}

/** Whether an agent is at work in the session now. */
async function isRunning(ctx: Reads, id: Id<"conversations">): Promise<boolean> {
  const rows = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q) => q.eq("conversation_id", id)).collect();
  return rows.some((r) => Date.now() - r.last_heartbeat < HEARTBEAT_ALIVE_MS && ACTIVE_AGENT_STATUSES.has(r.agent_status ?? ""));
}

/** What each step makes of one session. "would" is the only answer that is written. */
const JUDGE = {
  turnOff: async (_ctx: Reads, row: Session): Promise<Judged> =>
    row.share_token ? { result: "would", on_profile: !!row.profile_pinned_at } : { result: "already_off" },
  turnOffMessages: async (ctx: Reads, row: Session, s: Scope): Promise<Judged> => {
    const links = (await messageLinks(ctx, row, s.user_id)).mine.length;
    return links ? { result: "would", links } : { result: "already_off" };
  },
  makePrivate: async (ctx: Reads, row: Session, s: Scope): Promise<Judged> => {
    const open = row.is_private === false;
    // One marked private whose team_visibility still says summary or full is the team's to read (isConversationTeamVisibleSync).
    if (!open && (row.team_visibility ?? "private") === "private") return { result: "already_private" };
    // A team session is always the team's to read (patchConversationVisibility keeps it so).
    if (await isTeamOwnedConversation(ctx as QueryCtx, row._id, row)) return { result: "team_session" };
    // Private would take it from the role that holds it (roleDropForVisibility): a decision of its own.
    if (row.org_role_id) return { result: "held_by_role" };
    // Going private closes the message links of a session that is open until then (closingMessageLinks): someone else's are theirs to decide.
    const { mine, others } = open ? await messageLinks(ctx, row, s.user_id) : { mine: [], others: [] };
    if (others.length) return { result: "others_message_links" };
    return { result: "would", links: mine.length, link_on: !!row.share_token, running: await isRunning(ctx, row._id) };
  },
};
type Step = keyof typeof JUDGE;

async function judge(ctx: Reads, step: Step, raw: string, s: Scope): Promise<{ row: Session | null; judged: Judged }> {
  const id = ctx.db.normalizeId("conversations", raw);
  const row = id && (await ctx.db.get(id));
  const why = outside(row, s);
  return { row, judged: why || !row ? { result: why ?? "gone" } : await JUDGE[step](ctx, row, s) };
}

const batch = { ...scope, ids: v.array(v.string()) };
const inLimit = (ids: string[]) => { if (ids.length > SWEEP_BATCH) throw new Error(`At most ${SWEEP_BATCH} sessions a batch`); };

/** The dry run of a step: a query, so it cannot write. */
export const look = internalQuery({
  args: { ...batch, step: v.union(v.literal("turnOff"), v.literal("turnOffMessages"), v.literal("makePrivate")) },
  handler: async (ctx, args): Promise<Outcome[]> => {
    inLimit(args.ids);
    const out: Outcome[] = [];
    for (const id of args.ids) out.push({ id, ...(await judge(ctx, args.step, id, args)).judged });
    return out;
  },
});

/** The links that open now on these sessions: the session's own, the person's to single messages, and other people's with who made them. Only sessions with one are named, and of a session outside the person and team nothing is told. */
export const stillOpen = internalQuery({
  args: batch,
  handler: async (ctx, args) => {
    inLimit(args.ids);
    const out: { id: string; link_on: boolean; links_on: number; others_on: number; by: string[] }[] = [];
    for (const id of new Set(args.ids)) {
      const key = ctx.db.normalizeId("conversations", id);
      const row = key && (await ctx.db.get(key));
      if (!row || outside(row, args)) continue;
      const { mine, others } = await messageLinks(ctx, row, args.user_id);
      if (row.share_token || mine.length || others.length) out.push({ id, link_on: !!row.share_token, links_on: mine.length, others_on: others.length, by: [...new Set(others)] });
    }
    return out;
  },
});

/** Judge and write one batch, each row in the transaction that writes it. A throw rolls the whole batch back, so a batch is done or untouched. */
const writes = (step: Step, write: (ctx: MutationCtx, row: Session, userId: Id<"users">) => Promise<void>) => internalMutation({
  args: batch,
  handler: async (ctx: MutationCtx, args: Scope & { ids: string[] }): Promise<Outcome[]> => {
    inLimit(args.ids);
    const out: Outcome[] = [];
    for (const id of args.ids) {
      const { row, judged } = await judge(ctx, step, id, args);
      if (!row || judged.result !== "would") { out.push({ id, ...judged }); continue; }
      await write(ctx, row, args.user_id);
      out.push({ id, ...judged, result: "done", at: Date.now() });
    }
    return out;
  },
});

export const turnOff = writes("turnOff", async (ctx, row, userId) => {
  await writeShareLink(ctx, userId, row._id, null);
  if ((await ctx.db.get(row._id))?.share_token) throw new Error("A link was still on after it was turned off");
});

export const turnOffMessages = writes("turnOffMessages", async (ctx, row, userId) => {
  await turnOffMessageLinksFor(ctx, userId, row._id, (await messageLinks(ctx, row, userId)).mine);
  if ((await messageLinks(ctx, row, userId)).mine.length) throw new Error("A message link was still on after it was turned off");
});

export const makePrivate = writes("makePrivate", async (ctx, row, userId) => {
  if (row.share_token) throw new Error("Turn the session's own link off first");
  await patchConversationVisibility(ctx, row, PRIVATE_LOCK, userId);
  await advanceCommentsAccessRevision(ctx, row);
  const after = await ctx.db.get(row._id);
  if (after?.is_private !== true || after.team_visibility !== "private") throw new Error("A session was not private after the change");
  if (row.is_private === false && (await messageLinks(ctx, after, userId)).mine.length) throw new Error("A message link still opened after the change");
});

/** One page of the person's sessions in the team whose link is on. Reads sessions with a link only, through the token index. */
export const find = internalQuery({
  args: { ...scope, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("conversations").withIndex("by_share_token", (q) => q.gt("share_token", "")).paginate({ cursor: args.cursor, numItems: 100 });
    return { ...sorted(page.page.filter((c) => c.user_id === args.user_id), args), cursor: page.isDone ? null : page.continueCursor };
  },
});

/** One page of the person's own links to single messages, as the sessions they still open in. A session can come back on a later page. */
export const findMessages = internalQuery({
  args: { ...scope, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("message_shares").withIndex("by_user_conversation", (q) => q.eq("user_id", args.user_id)).paginate({ cursor: args.cursor, numItems: 25 });
    const rows = new Map<string, Session>();
    for (const link of page.page) {
      // A link made before links named their session is placed by its message.
      const id = link.conversation_id ?? (await ctx.db.get(link.message_id))?.conversation_id;
      const row = id && (await ctx.db.get(id));
      if (row && (await messageLinkOpens(ctx, link, row))) rows.set(row._id, row);
    }
    return { ...sorted([...rows.values()], args), cursor: page.isDone ? null : page.continueCursor };
  },
});

function sorted(rows: Session[], s: Scope) {
  const ids: string[] = [], left_out: { id: string; result: string }[] = [];
  for (const row of rows) {
    const result = outside(row, s);
    if (result) left_out.push({ id: row._id, result });
    else ids.push(row._id);
  }
  return { ids, left_out };
}

/** The sessions directly under these, whoever's they are: makePrivate judges each. The runner walks down level by level, and pages the ones with `more` through underOne. */
export const under = internalQuery({
  args: { ids: v.array(v.id("conversations")) },
  handler: async (ctx, args) => {
    inLimit(args.ids);
    const ids: string[] = [], more: string[] = [];
    for (const id of args.ids) {
      const rows = await ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q) => q.eq("parent_conversation_id", id)).take(FEW + 1);
      if (rows.length > FEW) more.push(id);
      else ids.push(...rows.map((c) => c._id));
    }
    return { ids, more };
  },
});

export const underOne = internalQuery({
  args: { id: v.id("conversations"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q) => q.eq("parent_conversation_id", args.id)).paginate({ cursor: args.cursor, numItems: 100 });
    return { ids: page.page.map((c) => c._id), cursor: page.isDone ? null : page.continueCursor };
  },
});
