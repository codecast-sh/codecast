// Temporary sessions: a session a person starts as temporary expires after it
// has sat idle, waits a day hidden, and is then deleted with everything derived
// from it. The state lives in temporary_sessions (conversationPagesSchema.ts),
// the hiding on the conversation's temporary_expired_at. sessionDelete.ts holds
// the functions that call these (the person's own, and the sweep).
import { ACTIVE_AGENT_STATUSES, HEARTBEAT_ALIVE_MS, STATUS_TRUST_TTL_MS } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { PRIVATE_LOCK } from "../privacy";
import { killConversation } from "../conversations";
import { stopRunningTurn } from "../assistant/turns";
import { startDeletion } from "../regulatedDeletion";
import { patchConversationVisibility } from "./conversationVisibility";
import { isRegulatedTeam } from "./accessLog";
import { dropPrioritySession } from "./prioritySessionCount";
import { priorityOfOwnSession } from "./prioritySessionRow";
import { purgeChildren, type PurgeBudget, type PurgeCounts } from "./purgeTree";
import { foldUsage } from "./usageDaily";
import { makePermanent, temporaryRowOf } from "./accessKeys";
import { scrubDerived, temporaryPlan } from "./temporaryPurge";
import { sessionIdsOf, traceOf } from "./temporaryTraces";

export { TEMPORARY_KEPT } from "./temporaryTables";

type Ctx = { db: any; scheduler?: any };

export const DEFAULT_IDLE_MS = 60 * 60_000;
export const MIN_IDLE_MS = 60_000;
export const MAX_IDLE_MS = 30 * 24 * 60 * 60_000;
/** How long an expired session waits, hidden, before its rows go. */
export const GRACE_MS = 24 * 60 * 60_000;
/** A message written this recently (by its own timestamp) means someone is still working in the session. */
export const RECENT_WRITE_MS = 2 * 60_000;
/** How long a purge chain holds its row against the sweep scheduling it again. */
export const PURGE_LEASE_MS = 10 * 60_000;

export async function idleMsFor(ctx: Ctx, userId: Id<"users">): Promise<number> {
  const row = await ctx.db.query("temporary_session_settings").withIndex("by_user", (q: any) => q.eq("user_id", userId)).first();
  return row?.idle_ms ?? DEFAULT_IDLE_MS;
}

/** The agent is mid-turn, blocked mid-turn on a prompt, or holding background work, on any machine: a fresh heartbeat
 *  in a status that is not a parked or finished one. An active status is trusted however long the session has been
 *  quiet (one tool can run for hours), so a wedged daemon only keeps its session from expiring, never the reverse.
 *  "waiting" is inferred from the transcript and decays to idle after the status trust window (agentStatus.ts).
 *  Also running: a hosted turn (queued or running) and a session being placed on or held for a cloud machine, whose
 *  heartbeat this backend does not see. With `recentWrites`, a message written in the last couple of minutes counts
 *  too: the daemon syncs it a moment after the agent finishes, and the idle clock has not seen it yet. */
export async function agentIsRunning(ctx: Ctx, conv: Doc<"conversations">, now: number, opts: { recentWrites?: boolean } = {}): Promise<boolean> {
  const rows = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).collect();
  const waitingStale = now - (conv.updated_at ?? 0) > STATUS_TRUST_TTL_MS;
  const beating = rows.some((m: any) => {
    if (now - (m.last_heartbeat ?? 0) >= HEARTBEAT_ALIVE_MS) return false;
    const s = m.agent_status as string | undefined;
    if (s === "waiting") return !waitingStale;
    return s === "permission_blocked" || (!!s && ACTIVE_AGENT_STATUSES.has(s));
  });
  if (beating) return true;
  if (conv.agent_type === "codecast") {
    for (const status of ["running", "queued"]) {
      if (await ctx.db.query("assistant_turns").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", status)).first()) return true;
    }
  }
  if ((conv as any).cloud_placement === "pending") return true;
  const machine = await ctx.db.query("cast_machines").withIndex("by_user", (q: any) => q.eq("user_id", conv.user_id)).first();
  if (machine?.held_conversation_ids?.some((id: unknown) => String(id) === String(conv._id))) return true;
  if (opts.recentWrites) {
    const last = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id)).order("desc").first();
    if (last && now - (last.timestamp ?? 0) < RECENT_WRITE_MS) return true;
  }
  return false;
}

/** Start a session as temporary: owner only, locked private, off the team for good unless something later shares it. */
export async function markTemporary(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">): Promise<{ phase: string }> {
  if (conv.user_id !== userId) throw new Error("Only the session's owner can make it temporary");
  if (conv.persistent || conv.parent_conversation_id) throw new Error("Only a session of its own can be temporary");
  if (await priorityOfOwnSession(ctx, conv)) throw new Error("A priority's own session cannot be temporary");
  const existing = await temporaryRowOf(ctx, conv._id);
  if (existing && existing.phase !== "permanent") return { phase: existing.phase };
  // Something made it permanent (a decision, a commit, a share): that is not undone by asking again. Only the person's own Keep is.
  if (existing && existing.permanent_reason !== "kept") throw new Error(`Something already points at this session (${existing.permanent_reason}), so it cannot be temporary`);
  const trace = await traceOf(ctx, { ...conv, is_private: true, team_visibility: "private", share_token: undefined } as Doc<"conversations">);
  if (trace) throw new Error(`Something already points at this session (${trace}), so it cannot be temporary`);
  // A session on a team's board leaves it: temporary means nobody else sees it.
  if (conv.is_private !== true || conv.team_visibility !== "private") await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
  const fields = { user_id: userId, conversation_id: conv._id, session_id: conv.session_id, phase: "active" as const, created_at: Date.now() };
  if (existing) await ctx.db.replace(existing._id, fields);
  else await ctx.db.insert("temporary_sessions", fields);
  return { phase: "active" };
}

/** Keep: the session is ordinary from now on, whether it was idle or inside its day of grace. */
export async function keepTemporary(ctx: Ctx, userId: Id<"users">, row: Doc<"temporary_sessions">): Promise<void> {
  if (row.user_id !== userId) throw new Error("Only the session's owner can keep it");
  if (row.phase === "permanent") return;
  if (row.phase === "deleting") throw new Error("This session is already being deleted");
  await makePermanent(ctx, row.conversation_id, "kept");
}

export type ExpireOutcome = "expired" | "permanent" | "busy" | "not_due" | "gone";

/** Expire one idle session, or make it permanent when something points at it, or leave it while its agent runs.
 *  `force` is Delete now: it skips the idle wait and the recent-write check, and stops a hosted runner first.
 *  The sweep never stops anything: a running hosted turn, or a quiet long tool call, is busy and the session stays.
 *  Nothing a Keep would need is cancelled: a queued message or an armed schedule is a trace, so a session that has
 *  one is made permanent above and the kill below finds nothing to cancel. */
export async function expireTemporary(ctx: Ctx, row: Doc<"temporary_sessions">, now: number, opts: { force?: boolean } = {}): Promise<ExpireOutcome> {
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv) { await ctx.db.delete(row._id); return "gone"; }
  if (conv.temporary_expired_at !== undefined) return "not_due";
  if (!opts.force && now - (conv.updated_at ?? 0) < (await idleMsFor(ctx, conv.user_id))) return "not_due";
  const trace = await traceOf(ctx, conv, row.earlier_session_ids);
  if (trace) { await makePermanent(ctx, conv._id, trace); return "permanent"; }
  if (opts.force && conv.agent_type === "codecast") await stopRunningTurn(ctx as any, conv._id);
  else if (await agentIsRunning(ctx, conv, now, { recentWrites: !opts.force })) return "busy";
  await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "temporary_expired" });
  await ctx.db.patch(conv._id, { temporary_expired_at: now });
  // The conversation may hold another session id than the one marked (a web or phone start carries a stub until the
  // daemon links the real one), so the row follows it and remembers the old one: the tombstone covers both.
  const earlier = [...new Set([...(row.earlier_session_ids ?? []), ...(row.session_id !== conv.session_id ? [row.session_id] : [])])];
  await ctx.db.patch(row._id, {
    phase: "expired", expired_at: now, delete_at: now + GRACE_MS, status_before: conv.status, inbox_killed_before: conv.inbox_killed_at,
    session_id: conv.session_id, ...(earlier.length ? { earlier_session_ids: earlier } : {}),
  });
  return "expired";
}

export type DeleteOutcome = "done" | "more" | "permanent" | "busy";

/** The one function that deletes a temporary session's rows, called at the end of its day and by Delete now once
 *  the day is up. The first pass checks once more that nothing points at the session and that no agent runs, scrubs
 *  the rows that outlive it, folds its spend into the owner's day rows (usage still adds up, no content stays), then
 *  starts the delete: the row goes to phase "deleting" (no Keep from here on), every session id it ever held is
 *  tombstoned, its priority hears of it, a regulated team gets its deletion record, and the conversation row goes.
 *  The rest purges every table derived from it through the shared plan (lib/temporaryPurge), a budgeted pass at a
 *  time. Called again until it says "done". */
export async function deleteTemporarySessionRows(ctx: Ctx, row: Doc<"temporary_sessions">, budget: PurgeBudget): Promise<DeleteOutcome> {
  const counts: PurgeCounts = {};
  const conv = await ctx.db.get(row.conversation_id);
  let ids = sessionIdsOf({ session_id: conv?.session_id ?? row.session_id }, [row.session_id, ...(row.earlier_session_ids ?? [])]);
  if (row.phase !== "deleting") {
    if (conv) {
      const trace = await traceOf(ctx, conv, ids);
      if (trace) { await makePermanent(ctx, conv._id, trace); return "permanent"; }
      if (await agentIsRunning(ctx, conv, Date.now())) return "busy";
      if ((await scrubDerived(ctx, conv, budget, counts)) !== "done") return "more";
    }
    await foldUsage(ctx, row.conversation_id);
    await ctx.db.patch(row._id, { phase: "deleting", session_id: ids[0], earlier_session_ids: ids.slice(1) });
    for (const sessionId of ids) {
      const tombstone = await ctx.db.query("deleted_sessions").withIndex("by_user_session", (q: any) => q.eq("user_id", row.user_id).eq("session_id", sessionId)).first();
      if (!tombstone) await ctx.db.insert("deleted_sessions", { user_id: row.user_id, session_id: sessionId, conversation_id: String(row.conversation_id), deleted_at: Date.now() });
    }
    if (conv) {
      await dropPrioritySession(ctx, conv);
      const team = conv.team_id && (await isRegulatedTeam(ctx, conv.team_id)) ? await ctx.db.get(conv.team_id) : null;
      if (team) {
        await startDeletion(ctx, { team, actorId: row.user_id, kind: "session", targetId: String(conv._id), targetLabel: conv.title ?? undefined, shortId: conv.short_id, roots: [{ plan: "conversation" as const, id: String(conv._id) }] });
      }
      await ctx.db.delete(conv._id);
    }
  }
  const outcome = await purgeChildren(ctx, temporaryPlan(ids), { _id: row.conversation_id, user_id: row.user_id }, budget, counts);
  if (outcome !== "done") return "more";
  await ctx.db.delete(row._id);
  return "done";
}
