// When the session overview is written again (sessionNarratives.ts), and the
// half of it that managedSessions calls on every turn end. Kept apart from the
// writer so the status path imports neither the model call nor conversations.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import type { MutationCtx } from "../functions";

/** While the agent works, a rewrite waits for this much news and this long since the last. */
export const BUSY_MESSAGES = 60;
export const BUSY_WAIT_MS = 20 * 60_000;
/** A settled turn is written once it has been quiet this long, so its last messages have synced. */
export const SETTLE_MS = 20_000;
/** Quick back and forth is written together: settled turns this close to the last write wait it out. */
export const SETTLED_WAIT_MS = 4 * 60_000;
/** The overview is written only while someone has it open: the panel says so every five minutes
 *  (OVERVIEW_LOOK_MS in web/hooks/useSessionNarrative.ts). A session closed since waits for its next look. */
export const VIEWED_MS = 6 * 60_000;

/** When the overview should next be written (now or earlier: it is due), or null when nothing calls for it. */
export function narrativeDueAt(s: { count: number; writtenCount?: number; writtenAt?: number; working: boolean; quietSince: number }): number | null {
  if (s.writtenAt === undefined || s.writtenCount === undefined) return s.count > 0 ? 0 : null;
  const news = s.count - s.writtenCount;
  // Messages are gone that it was written from: it is written again from what is left.
  if (news < 0) return 0;
  if (news === 0) return null;
  if (s.working) return news >= BUSY_MESSAGES ? s.writtenAt + BUSY_WAIT_MS : null;
  return Math.max(s.quietSince + SETTLE_MS, s.writtenAt + SETTLED_WAIT_MS);
}

/** Whether an overview tells what happened, as they do since Dec 28, 2026. An earlier one gives each request a single result, so it is written again at the next look. Only these carry `left`, empty or not; an overview of either kind may have no steps to tell by. */
export const toldInFull = (n: NonNullable<Doc<"session_narratives">["narrative"]>) => n.left !== undefined;

export async function readNarrativeRow(ctx: { db: any }, conversationId: Id<"conversations">) {
  return await ctx.db.query("session_narratives").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).first();
}

const readRecord = (ctx: { db: any }, id: Id<"conversations">): Promise<Doc<"session_narrative_records"> | null> =>
  ctx.db.query("session_narrative_records").withIndex("by_conversation", (q: any) => q.eq("conversation_id", id)).first();

/**
 * Words the overview may rest on were removed or rewritten, so everything made
 * from them goes now: the overview, the notes and the typed lines. A write in
 * progress finds its row gone and stores nothing. The next look writes a new
 * one from the messages as they are. `since`: the oldest message touched; when
 * everything stored was made before it, nothing has to go.
 */
export async function forgetNarrative(ctx: { db: any }, conversationId: Id<"conversations">, since?: number): Promise<void> {
  const row = await readNarrativeRow(ctx, conversationId);
  const record = await readRecord(ctx, conversationId);
  if (since !== undefined && row?.status !== "pending" && since > Math.max(row?.covered_at ?? 0, record?.after.timestamp ?? 0)) return;
  if (row) await ctx.db.delete(row._id);
  if (record) await ctx.db.delete(record._id);
}

/** Whether a patch to a stored message takes back words an overview may hold. Text that only grows, as a streaming reply does, takes nothing back. */
export function rewritesWords(before: { content?: string; tool_calls?: unknown[] }, patch: Record<string, unknown>, behindHead: boolean): boolean {
  if (typeof patch.content === "string" && !patch.content.startsWith(before.content ?? "")) return true;
  return behindHead && patch.tool_calls !== undefined && !!before.tool_calls?.length;
}

/** Error banners the harness took back after a retry. They sit at the end, so the overview is only made due again, unless one is already in the notes. */
export async function retractFromNarrative(ctx: { db: any }, conversationId: Id<"conversations">, removed: ReadonlyArray<{ timestamp: number }>): Promise<void> {
  if (!removed.length) return;
  const row = await readNarrativeRow(ctx, conversationId);
  if (!row) return;
  const noted = (await readRecord(ctx, conversationId))?.after.timestamp;
  if (noted !== undefined && removed.some((m) => m.timestamp <= noted)) return forgetNarrative(ctx, conversationId);
  if (row.written_count !== undefined) await ctx.db.patch(row._id, { written_count: Math.max(0, row.written_count - removed.length) });
}

/** Called from applyAgentStatus when a turn ends: a session someone reads beside its overview gets it refreshed. */
export async function scheduleNarrativeRefresh(ctx: MutationCtx, conversationId: Id<"conversations">): Promise<void> {
  const row = await readNarrativeRow(ctx, conversationId);
  if (!row || Date.now() - row.viewed_at > VIEWED_MS) return;
  await ctx.scheduler.runAfter(SETTLE_MS, (internal as any).sessionNarratives.refresh, { conversation_id: conversationId });
}
