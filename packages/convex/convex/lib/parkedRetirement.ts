// When a parked session's managed_sessions row goes.
//
// The daemon stops an idle agent to free the machine and keeps beating its row
// as "hibernated", so that a wake the session waits on still counts (a run wake
// counts only on a beating row). Nothing ended that: every one-off worker is
// parked 15 minutes after its last turn, its row beat for ever, and by
// 2026-12-20 one account had 3,466 live rows, about 95% of them parked. Every
// query that reads something per live row then failed at Convex's 4,096-call
// limit, one after another.
//
// So a park ends once its session is finished and waits on nothing. The row is
// only the daemon's report: the conversation stays, files in the inbox the same
// way without it, and the next message resumes the agent as it does any session
// older than its row. Two places ask: a parked row's own beat
// (managedSessions.heartbeatBatch), and the dead-row reaper for a machine that
// has gone quiet.
import { isClosedSession, isSettleVerdictCurrent, openDialogOf, ownerToldThisEpisode, waitReachedPeople } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";

type Ctx = { db: any };
type ParkedRow = Pick<Doc<"managed_sessions">, "_id" | "agent_status" | "agent_status_updated_at" | "hibernated_at" | "conversation_id">;

/** How long a finished session stays listed as parked. */
export const PARK_RETIRE_MS = 60 * 60_000;

/**
 * The agent pinned done, or never pinned and its last turn is delivered: the session it reports to was told of it, or
 * the settle classifier judged it done. Most one-off workers end without a pin: on 2026-12-31 they were three in four of
 * an account's 4,700 live rows, all read by every inbox status run. Any other pin is the agent's word and stands.
 */
function delivered(conv: Doc<"conversations">): boolean {
  if (conv.thread_state_status) return conv.thread_state_status === "done";
  if (openDialogOf(conv) || waitReachedPeople(conv)) return false;
  return ownerToldThisEpisode(conv) || (conv.settle_verdict === "done" && isSettleVerdictCurrent(conv));
}

/** The session is over and no wake is due that needs its row beating. */
export function isFinishedSession(conv: Doc<"conversations">): boolean {
  if (conv.inbox_killed_at || isClosedSession(conv)) return true;
  return delivered(conv)
    && (conv.parked_wake_kind ?? "none") === "none"
    && !conv.has_pending_messages
    && !conv.pending_api_error
    && !conv.session_error
    && conv.last_message_role !== "user";
}

async function hasOpenQuestion(ctx: Ctx, conversationId: unknown): Promise<boolean> {
  const last = await ctx.db.query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId))
    .order("desc")
    .first();
  return last?.role === "assistant" && !!last.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion");
}

/** This row is a park with nothing left to wait for. */
export async function isSpentPark(ctx: Ctx, row: ParkedRow, now: number): Promise<boolean> {
  if (row.agent_status !== "hibernated" || !row.conversation_id) return false;
  if (now - (row.hibernated_at ?? row.agent_status_updated_at ?? now) < PARK_RETIRE_MS) return false;
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv) return true;
  if (!isFinishedSession(conv)) return false;
  return !!conv.inbox_killed_at || isClosedSession(conv) || !(await hasOpenQuestion(ctx, conv._id));
}

/** Delete the row if it is a spent park. The daemon then hears "no row" and drops the park. */
export async function retireSpentPark(ctx: Ctx, row: ParkedRow, now: number): Promise<boolean> {
  if (!(await isSpentPark(ctx, row, now))) return false;
  await ctx.db.delete(row._id);
  return true;
}

/** The dead rows a reap may take: every one but a park still waiting to resume. */
export async function withoutWaitingParks<T extends ParkedRow>(ctx: Ctx, rows: readonly T[], now: number = Date.now()): Promise<T[]> {
  const out: T[] = [];
  for (const row of rows) if (row.agent_status !== "hibernated" || (await isSpentPark(ctx, row, now))) out.push(row);
  return out;
}
