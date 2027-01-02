// The session overview: the panel beside a conversation that says what was
// asked for, what came of it and where it stands (web: components/overview).
//
//   touch    (sessionNarrativeAsk.ts) the client says someone has the session
//            open beside its overview, and asks for a write when one is due
//   refresh  the same question after a turn ends (lib/sessionNarrativeTrigger),
//            for a session someone has open and every other one in an inbox,
//            so the overview is there before anyone opens the session
//   write    (sessionNarrativeWriter.ts) reads the messages and asks the model
//   settle   puts the overview on the row; the old one stands until then
//   forConversation  the row, for anyone who may read the session
//   forMany  the written ones among the sessions a client is about to open
//
// The model writes the words. Who asked, when, and which message a line rests
// on come from the messages, and what waits on a person right now comes from
// the client's own live records.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";
import { internalMutation, internalQuery, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { canAccessConversation } from "./lib/access";
import { bumpWindow } from "./ipRateLimit";
import { BUSY_MESSAGES, keepsReady, narrativeDueAt, READY_WAIT_MS, readNarrativeRow, toldInFull, VIEWED_MS } from "./lib/sessionNarrativeTrigger";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { chapterNoteFields, narrativeFields, recordLineFields, skippedFields } from "./sessionNarrativesSchema";

/** A write that never settled (a timeout, a restart) fails after this; an action may run ten minutes. */
export const PENDING_EXPIRE_MS = 11 * 60_000;
/** A failed write is tried again by the next look once this has passed. */
const RETRY_AFTER_MS = 5 * 60_000;

/** Writes one session may take in an hour, whoever is looking and whatever asked for them. */
export const SESSION_RATE = { max: 8, window_ms: 60 * 60_000 };

/** Overviews written ahead for one person's sessions in a day: a whole inbox of first ones, and a busy day's rewrites. */
export const READY_RATE = { max: 500, window_ms: 24 * 60 * 60_000 };
/** Sessions one client may ask about at a time. */
export const MANY = 40;

export type NarrativeView = Pick<Doc<"session_narratives">, "status" | "narrative" | "covered_at" | "written_at" | "skipped" | "error_code">;

/** The conversation, when the caller may read it and its workspace has the overview on. */
export async function narrativeReader(ctx: QueryCtx, conversationId: Id<"conversations">) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return null;
  if (!(await workspaceHasFeature(ctx, { team_id: conversation.team_id, user_id: conversation.user_id }, "session_overview"))) return null;
  return { userId, conversation };
}

const viewOf = ({ status, narrative, covered_at, written_at, skipped, error_code }: Doc<"session_narratives">): NarrativeView => ({ status, narrative, covered_at, written_at, skipped, error_code });

export const forConversation = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<NarrativeView | null> => {
    if (!(await narrativeReader(ctx, args.conversation_id))) return null;
    const row = await readNarrativeRow(ctx, args.conversation_id);
    return row && viewOf(row);
  },
});

/** The written overviews among these sessions, for a client that keeps the ones it may open next. `covers`: the message count each was written from, 0 for one in the old form. A session it leaves out has none this person may read; null answers a caller who is not signed in, and says nothing of any session. */
export const forMany = query({
  args: { conversation_ids: v.array(v.id("conversations")) },
  handler: async (ctx, args): Promise<Array<NarrativeView & { conversation_id: Id<"conversations">; covers: number }> | null> => {
    if (!(await getAuthUserId(ctx))) return null;
    const rows = await Promise.all(args.conversation_ids.slice(0, MANY).map(async (id) => {
      const row = await readNarrativeRow(ctx, id);
      if (!row?.narrative || !(await narrativeReader(ctx, id))) return null;
      return { ...viewOf(row), conversation_id: id, covers: toldInFull(row.narrative) ? row.written_count ?? 0 : 0 };
    }));
    return rows.filter((r) => r !== null);
  },
});

/** Start a write when one is due, or come back when it will be. `spend` is asked only when a model call follows. `ahead`: nobody is looking, so a turn in progress is left to end first, which asks again. An agent that is hardly ever between turns is written up in the middle of one, once there is much to tell and the last telling is hours old. */
export async function writeWhenDue(ctx: MutationCtx, conversation: Doc<"conversations">, row: Doc<"session_narratives">, spend?: () => Promise<boolean>, ahead = false): Promise<void> {
  if (row.status === "pending") return;
  const now = Date.now();
  if (row.status === "failed" && now - row.asked_at < RETRY_AFTER_MS) return;
  const live = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversation._id)).order("desc").first();
  const working = ACTIVE_AGENT_STATUSES.has(live?.agent_status ?? "");
  const longUntold = conversation.message_count - (row.written_count ?? 0) >= BUSY_MESSAGES && now - (row.written_at ?? 0) > READY_WAIT_MS;
  if (ahead && working && !longUntold) return;
  const written = !row.narrative || toldInFull(row.narrative) ? row : undefined;
  const at = narrativeDueAt({
    count: conversation.message_count,
    writtenCount: written?.written_count,
    writtenAt: written?.written_at,
    working,
    quietSince: conversation.updated_at,
  });
  if (at === null) return;
  if (at > now) {
    await ctx.scheduler.runAt(at, (internal as any).sessionNarratives.refresh, { conversation_id: conversation._id });
    return;
  }
  if (spend && !(await spend())) return;
  if (!(await bumpWindow(ctx.db, `overview-session:${conversation._id}`, SESSION_RATE.max, SESSION_RATE.window_ms)).ok) return;
  // Fewer messages than it was written from: some are gone, whichever path took them, so nothing made from them is kept.
  const lost = row.written_count !== undefined && conversation.message_count < row.written_count;
  if (lost) {
    const record = await recordOf(ctx, conversation._id);
    if (record) await ctx.db.delete(record._id);
  }
  await ctx.db.patch(row._id, { status: "pending", asked_at: now, error_code: undefined, ...(lost ? { narrative: undefined, written_count: undefined, written_at: undefined, covered_at: undefined, skipped: undefined } : {}) });
  await ctx.scheduler.runAfter(0, (internal as any).sessionNarrativeWriter.write, { conversation_id: conversation._id, ask: now });
  await ctx.scheduler.runAfter(PENDING_EXPIRE_MS, (internal as any).sessionNarratives.settle, { conversation_id: conversation._id, ask: now, error_code: "TIMEOUT" });
}

export const refresh = internalMutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return;
    const row = await readNarrativeRow(ctx, args.conversation_id);
    const viewed = !!row && Date.now() - row.viewed_at <= VIEWED_MS;
    if (!viewed && !keepsReady(conversation, row, Date.now())) return;
    if (!(await workspaceHasFeature(ctx, { team_id: conversation.team_id, user_id: conversation.user_id }, "session_overview"))) return;
    if (viewed) return void (await writeWhenDue(ctx, conversation, row));
    await writeAhead(ctx, conversation, row);
  },
});

/** Write the overview of a session nobody has open, within its person's daily share. */
export async function writeAhead(ctx: MutationCtx, conversation: Doc<"conversations">, found: Doc<"session_narratives"> | null): Promise<void> {
  const row = found ?? (await newRow(ctx, conversation._id, 0));
  await writeWhenDue(ctx, conversation, row, async () => (await bumpWindow(ctx.db, `overview-ready:${conversation.user_id}`, READY_RATE.max, READY_RATE.window_ms)).ok, true);
}

/** A new row starts settled with nothing written, which is what makes it due. */
export const newRow = async (ctx: MutationCtx, conversation_id: Id<"conversations">, viewed_at: number): Promise<Doc<"session_narratives">> =>
  (await ctx.db.get(await ctx.db.insert("session_narratives", { conversation_id, status: "ready", asked_at: 0, viewed_at })))!;

/** Put the write named by `ask` on the row: its overview, or why there is none. `unfinished`: it took its share of the notes and there is more to read, so the overview stands as it was, for as far as it says it goes. */
export const settle = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    ask: v.number(),
    narrative: v.optional(narrativeFields),
    written_count: v.optional(v.number()),
    covered_at: v.optional(v.number()),
    skipped: v.optional(skippedFields),
    unfinished: v.optional(v.boolean()),
    error_code: v.optional(v.string()),
  },
  handler: async (ctx, { conversation_id, ask, narrative, written_count, covered_at, skipped, unfinished, error_code }) => {
    const row = await readNarrativeRow(ctx, conversation_id);
    if (!row || row.status !== "pending" || row.asked_at !== ask) return;
    if (unfinished) await ctx.db.patch(row._id, { status: "ready" });
    else if (!narrative) return void (await ctx.db.patch(row._id, { status: "failed", error_code: error_code ?? "FAILED" }));
    else {
      // An error banner taken back during the write is not a deletion: a count above the session's own would read as one.
      const count = (await ctx.db.get(conversation_id))?.message_count;
      if (written_count !== undefined && count !== undefined) written_count = Math.min(written_count, count);
      await ctx.db.patch(row._id, { status: "ready", narrative, written_count, covered_at, skipped, written_at: Date.now(), error_code: undefined });
    }
    // A turn that ended while this was being written asked for nothing: look once more. It is also how an unfinished one goes on.
    await ctx.scheduler.runAfter(0, (internal as any).sessionNarratives.refresh, { conversation_id });
  },
});

const recordOf = (ctx: QueryCtx, id: Id<"conversations">) =>
  ctx.db.query("session_narrative_records").withIndex("by_conversation", (q) => q.eq("conversation_id", id)).first();

/** What a write starts from, or null when it was overtaken. */
export const start = internalQuery({
  args: { conversation_id: v.id("conversations"), ask: v.number() },
  handler: async (ctx, args) => {
    const row = await readNarrativeRow(ctx, args.conversation_id);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!row || !conversation || row.status !== "pending" || row.asked_at !== args.ask) return null;
    return { owner: conversation.user_id, count: conversation.message_count, previous: row.narrative ?? null, record: await recordOf(ctx, args.conversation_id) };
  },
});

/** Keep what a write put into notes, while it is still the write in progress. False: it was overtaken, or its messages were removed. */
export const saveRecord = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    ask: v.number(),
    after: v.object({ timestamp: v.optional(v.number()), creation_time: v.number(), skip: v.number() }),
    n: v.number(),
    said: v.array(recordLineFields),
    notes: v.array(chapterNoteFields),
    skipped: v.optional(skippedFields),
  },
  handler: async (ctx, { ask, ...record }): Promise<boolean> => {
    // The conversation, or words these notes rest on, may have been deleted mid-write (forgetNarrative): nothing comes back.
    const live = await readNarrativeRow(ctx, record.conversation_id);
    if (live?.status !== "pending" || live.asked_at !== ask || !(await ctx.db.get(record.conversation_id))) return false;
    const row = await recordOf(ctx, record.conversation_id);
    if (row) await ctx.db.patch(row._id, { after: record.after, n: record.n, said: record.said, notes: record.notes, skipped: record.skipped });
    else await ctx.db.insert("session_narrative_records", record);
    return true;
  },
});
