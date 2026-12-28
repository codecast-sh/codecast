// The session overview: the panel beside a conversation that says what was
// asked for, what came of it and where it stands (web: components/overview).
//
//   touch    (sessionNarrativeAsk.ts) the client says someone has the session
//            open beside its overview, and asks for a write when one is due
//   refresh  the same question after a turn ends (lib/sessionNarrativeTrigger)
//   write    (sessionNarrativeWriter.ts) reads the messages and asks the model
//   settle   puts the overview on the row; the old one stands until then
//   forConversation  the row, for anyone who may read the session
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
import { narrativeDueAt, readNarrativeRow, toldInFull, VIEWED_MS } from "./lib/sessionNarrativeTrigger";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { chapterNoteFields, narrativeFields, recordLineFields, skippedFields } from "./sessionNarrativesSchema";

/** A write that never settled (a timeout, a restart) fails after this; an action may run ten minutes. */
export const PENDING_EXPIRE_MS = 11 * 60_000;
/** A failed write is tried again by the next look once this has passed. */
const RETRY_AFTER_MS = 5 * 60_000;

/** Writes one session may take in an hour, whoever is looking and whatever asked for them. */
export const SESSION_RATE = { max: 8, window_ms: 60 * 60_000 };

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

export const forConversation = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<NarrativeView | null> => {
    if (!(await narrativeReader(ctx, args.conversation_id))) return null;
    const row = await readNarrativeRow(ctx, args.conversation_id);
    if (!row) return null;
    const { status, narrative, covered_at, written_at, skipped, error_code } = row;
    return { status, narrative, covered_at, written_at, skipped, error_code };
  },
});

/** Start a write when one is due, or come back when it will be. `spend` is asked only when a model call follows. */
export async function writeWhenDue(ctx: MutationCtx, conversation: Doc<"conversations">, row: Doc<"session_narratives">, spend?: () => Promise<boolean>): Promise<void> {
  if (row.status === "pending") return;
  const now = Date.now();
  if (row.status === "failed" && now - row.asked_at < RETRY_AFTER_MS) return;
  const live = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversation._id)).order("desc").first();
  const written = !row.narrative || toldInFull(row.narrative) ? row : undefined;
  const at = narrativeDueAt({
    count: conversation.message_count,
    writtenCount: written?.written_count,
    writtenAt: written?.written_at,
    working: ACTIVE_AGENT_STATUSES.has(live?.agent_status ?? ""),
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
    const row = await readNarrativeRow(ctx, args.conversation_id);
    if (!conversation || !row || Date.now() - row.viewed_at > VIEWED_MS) return;
    if (!(await workspaceHasFeature(ctx, { team_id: conversation.team_id, user_id: conversation.user_id }, "session_overview"))) return;
    await writeWhenDue(ctx, conversation, row);
  },
});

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
