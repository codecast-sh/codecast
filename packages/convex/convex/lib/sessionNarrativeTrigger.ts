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
/** Someone has it open: the panel says so every five minutes (OVERVIEW_LOOK_MS in web/hooks/useSessionNarrative.ts). */
export const VIEWED_MS = 6 * 60_000;
/** A session a person wrote in this recently keeps an overview ready, so opening it never waits for one. */
export const READY_MS = 3 * 24 * 60 * 60_000;
/** With nobody looking and nothing new from a person, what the agent did since is written this seldom. */
export const READY_WAIT_MS = 3 * 60 * 60_000;

type Followed = Pick<Doc<"conversations">, "message_count" | "last_person_turn_at" | "is_subagent" | "is_workflow_sub" | "agent_task_id" | "inbox_dismissed_at" | "inbox_killed_at">;
type Written = Pick<Doc<"session_narratives">, "written_at" | "covered_at" | "narrative">;

/** Whether a session nobody has open should have an overview written for whoever opens it next. */
export function keepsReady(c: Followed, row: Written | null | undefined, now: number): boolean {
  if (c.is_subagent || c.is_workflow_sub || c.agent_task_id || c.inbox_dismissed_at || c.inbox_killed_at) return false;
  const wrote = c.last_person_turn_at;
  if (!wrote || !c.message_count || now - wrote > READY_MS) return false;
  if (row?.written_at === undefined || (row.narrative && !toldInFull(row.narrative))) return true;
  // Against the newest message it was written from, not when it was finished: a request sent while it was being written is not in it.
  return wrote > (row.covered_at ?? row.written_at) || now - row.written_at > READY_WAIT_MS;
}

/** Whether this person has put the overview away (their own setting, open unless they closed it: resolveOverviewOpen in web/lib/uiPrefDefaults.ts), so there is nothing to have ready for them. */
export async function overviewPutAway(ctx: { db: any }, userId: Id<"users">): Promise<boolean> {
  const state = await ctx.db.query("client_state").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).first();
  return state?.ui?.overview_open === false;
}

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

/** Called from applyAgentStatus when a turn ends: a session someone reads beside its overview gets it refreshed, and one a person is following gets it ready. */
export async function scheduleNarrativeRefresh(ctx: MutationCtx, conversationId: Id<"conversations">): Promise<void> {
  const row = await readNarrativeRow(ctx, conversationId);
  const now = Date.now();
  if (!row || now - row.viewed_at > VIEWED_MS) {
    const conversation = await ctx.db.get(conversationId);
    if (!conversation || !keepsReady(conversation, row, now)) return;
  }
  await ctx.scheduler.runAfter(SETTLE_MS, (internal as any).sessionNarratives.refresh, { conversation_id: conversationId });
}
