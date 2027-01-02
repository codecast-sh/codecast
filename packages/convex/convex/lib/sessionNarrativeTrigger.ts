// When the session overview is written again (sessionNarratives.ts), and the
// half of it that managedSessions calls on every turn end. Kept apart from the
// writer so the status path imports neither the model call nor conversations.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import type { MutationCtx } from "../functions";
import { finishedChild, isOrphanOrSubagent, isRunLog, waitReachedPeople } from "@codecast/shared/contracts";

/** While the agent works, a rewrite waits for this much news and this long since the last. */
export const BUSY_MESSAGES = 60;
export const BUSY_WAIT_MS = 20 * 60_000;
/** A settled turn is written once it has been quiet this long, so its last messages have synced. */
export const SETTLE_MS = 20_000;
/** Quick back and forth is written together: settled turns this close to the last write wait it out. */
export const SETTLED_WAIT_MS = 4 * 60_000;
/** Someone has it open: the panel says so every five minutes (OVERVIEW_LOOK_MS in web/hooks/useSessionNarrative.ts). */
export const VIEWED_MS = 6 * 60_000;
/** A person who wrote in a session this recently is following it. */
export const FOLLOWED_MS = 3 * 24 * 60 * 60_000;
/** With nobody looking and nothing new from a person, what the agent did since is written this seldom in a session someone follows, and this seldom in the rest. */
export const READY_WAIT_MS = 3 * 60 * 60_000;
export const IDLE_WAIT_MS = 24 * 60 * 60_000;
/** The write failed because the model could not be reached, which says nothing of the session: the next look may try again. */
export const UNREACHED = "MODEL_UNREACHED";

type Followed = Parameters<typeof standsInInbox>[0] & Pick<Doc<"conversations">, "message_count" | "last_person_turn_at" | "inbox_dismissed_at" | "inbox_killed_at">;
type Written = Pick<Doc<"session_narratives">, "status" | "asked_at" | "error_code" | "written_at" | "covered_at" | "narrative">;

/** Whether a session stands as a row of its own in someone's inbox, by the inbox's own rules. A nested one does once a person took it up, owns it, was brought its wait, or its lead let go of it unfinished. */
function standsInInbox(c: Parameters<typeof isRunLog>[0] & Parameters<typeof isOrphanOrSubagent>[0] & Parameters<typeof finishedChild>[0] & Pick<Doc<"conversations">, "parent_released_at" | "owner_user_id">): boolean {
  if (isRunLog(c)) return false;
  return !isOrphanOrSubagent(c) || waitReachedPeople(c) || (!!(c.parent_released_at || c.owner_user_id) && !finishedChild(c));
}

/** Whether a session nobody has open should have an overview written for whoever opens it next. Every session that stands in an inbox has one, whoever or whatever started it and whether or not the panel is open anywhere; a worker nested under its lead has none until someone looks, and nor has the log of a workflow run, which is no conversation. */
export function keepsReady(c: Followed, row: Written | null | undefined, now: number): boolean {
  if (!standsInInbox(c) || c.inbox_dismissed_at || c.inbox_killed_at || !c.message_count) return false;
  const wrote = c.last_person_turn_at ?? 0;
  const wait = now - wrote > FOLLOWED_MS ? IDLE_WAIT_MS : READY_WAIT_MS;
  // One the model would not write is not asked for again at every turn.
  if (row?.status === "failed" && row.error_code !== UNREACHED) return wrote > row.asked_at || now - row.asked_at > wait;
  if (row?.written_at === undefined || (row.narrative && !toldInFull(row.narrative))) return true;
  // Against the newest message it was written from, not when it was finished: a request sent while it was being written is not in it.
  return wrote > (row.covered_at ?? row.written_at) || now - row.written_at > wait;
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

/** Called from applyAgentStatus when a turn ends: a session someone reads beside its overview gets it refreshed, and any other in an inbox gets it ready. */
export async function scheduleNarrativeRefresh(ctx: MutationCtx, conversationId: Id<"conversations">): Promise<void> {
  const row = await readNarrativeRow(ctx, conversationId);
  const now = Date.now();
  if (!row || now - row.viewed_at > VIEWED_MS) {
    const conversation = await ctx.db.get(conversationId);
    if (!conversation || !keepsReady(conversation, row, now)) return;
  }
  await ctx.scheduler.runAfter(SETTLE_MS, (internal as any).sessionNarratives.refresh, { conversation_id: conversationId });
}
