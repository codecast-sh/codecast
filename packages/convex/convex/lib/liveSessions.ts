// The one way to read "this user's live managed sessions".
//
// managed_sessions is heartbeat-hot: every live session rewrites its row every
// ~45s, and Convex keeps ~10 days of old index versions, so any index range
// that covers a row's history wades through a tombstone graveyard (see the
// reapStaleManagedSessions comment in managedSessions.ts). An unbounded
// `by_user_id` collect therefore times out with "too many system operations"
// even though the current row count is small — which is what took down
// tasks.webActiveSessions. Seeking `by_user_heartbeat` with a lower bound
// lands in the recent sliver past the graveyard: tombstones carry OLD
// heartbeat values, so they sort outside the window.
//
// Callers that need dead-but-recent rows too (e.g. the inbox's status maps)
// are a different read and must not funnel through this.

import type { Doc, Id } from "../_generated/dataModel";
import { HEARTBEAT_ALIVE_MS } from "../inboxFilters";

export async function listLiveManagedSessions(
  ctx: { db: any },
  userId: Id<"users">,
  opts?: { now?: number; aliveMs?: number },
): Promise<Doc<"managed_sessions">[]> {
  const now = opts?.now ?? Date.now();
  const aliveMs = opts?.aliveMs ?? HEARTBEAT_ALIVE_MS;
  return ctx.db
    .query("managed_sessions")
    .withIndex("by_user_heartbeat", (q: any) =>
      q.eq("user_id", userId).gt("last_heartbeat", now - aliveMs),
    )
    .collect();
}

// The live rows whose agent is running: live, minus the sessions a park
// stopped. A parked session keeps beating as hibernated until a wake, so it
// stays live for wake routing and the reaper, but it is working on nothing
// (taskOwner.isSessionWorking and the inbox tally say the same). A busy person
// parks thousands across their machines: on 2026-12-20 one account's live set
// passed 3,466 rows, ~95% hibernated, and the readers that fetch each row's
// conversation to find the task it holds (tasks.webActiveSessions, the plan
// views) failed Convex's 4,096-read limit on every call. Those readers start
// here, so their per-row reads scale with running sessions, not parked ones.
export async function listRunningManagedSessions(
  ctx: { db: any },
  userId: Id<"users">,
  opts?: { now?: number; aliveMs?: number },
): Promise<Doc<"managed_sessions">[]> {
  const rows = await listLiveManagedSessions(ctx, userId, opts);
  return rows.filter((s) => s.agent_status !== "hibernated");
}

/** At most `cap` rows, for a reader that spends calls on each: running agents first, then parked ones, newest beat or park first. */
export function busiestRows<T extends { agent_status?: string; hibernated_at?: number; last_heartbeat: number }>(rows: readonly T[], cap: number): T[] {
  const parked = (s: T) => Number(s.agent_status === "hibernated");
  const at = (s: T) => (parked(s) ? s.hibernated_at ?? s.last_heartbeat : s.last_heartbeat);
  return [...rows].sort((a, b) => parked(a) - parked(b) || at(b) - at(a)).slice(0, cap);
}

// A row a daemon process stands behind. A hosted assistant conversation's
// status row (managed_sessions.hosted) is not one: its heartbeat proves a
// running turn, so daemon-only reads (user-wide daemon liveness, the reaper,
// the process monitor) skip it, while per-conversation liveness keeps it.
// A daemon row leaves `hosted` unset, so a row stamped `hosted: false` does
// not count as a daemon.
export function isDaemonManagedRow(row: { hosted?: boolean }): boolean {
  return row.hosted === undefined;
}

// Conversation ids of the user's live sessions — the shape most call sites
// actually want (rows without a conversation_id are unlinked daemons).
export async function liveConversationIdSet(
  ctx: { db: any },
  userId: Id<"users">,
  opts?: { now?: number; aliveMs?: number },
): Promise<Set<string>> {
  const sessions = await listLiveManagedSessions(ctx, userId, opts);
  return new Set(
    sessions.filter((s) => s.conversation_id).map((s) => s.conversation_id!.toString()),
  );
}

/** Up to this many subagents are looked up one by one; a wider pick reads the person's live rows at once, to stay under the call limit. */
export const LIVE_LOOKUPS = 50;

/**
 * Which of these conversations have a live agent process, asked only of the
 * subagents, the only ones a move is judged by it for (sessionMigrations.heldReason). Heartbeats rewrite every
 * live row every few seconds, so a mutation that reads all of a busy person's
 * keeps conflicting with them until Convex gives up on it: starting the move of
 * one session failed that way three times in four on 2026-12-26.
 */
export async function liveAgentsOf(ctx: { db: any }, userId: Id<"users">, convs: ReadonlyArray<{ _id?: string; is_subagent?: boolean }>): Promise<Set<string>> {
  const ids = [...new Set(convs.filter((c) => c.is_subagent && c._id).map((c) => String(c._id)))];
  const since = Date.now() - HEARTBEAT_ALIVE_MS;
  const rows = ids.length > LIVE_LOOKUPS
    ? await listLiveManagedSessions(ctx, userId)
    : (await Promise.all(ids.map((id) => ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect())))
        .flat().filter((s: any) => String(s.user_id) === String(userId) && s.last_heartbeat > since);
  return new Set(rows.filter((s: any) => s.conversation_id && isDaemonManagedRow(s)).map((s: any) => String(s.conversation_id)));
}

const DAY_MS = 86_400_000;
// Half days where the rows are: the largest account adds 600 to 700 a day, and the
// run waits for its longest range. The last edge lies ahead until noon UTC.
const MANAGED_ROW_AGES_DAYS = [35, 20, 12, 7, 4, 3, 2.5, 2, 1.5, 1, 0.5, 0, -0.5];

/** Every managed_sessions row of a user, oldest first, as one range would give
 *  them. Convex reads one range page after page, about 0.5 ms a row: 1.35 s for
 *  the 2,500 rows of the largest account (2027-01-01). Ranges by age run at the
 *  same time. The ages count from midnight UTC, so runs within a day read alike. */
export async function managedRowsOf(ctx: { db: any }, userId: Id<"users">, now: number): Promise<Doc<"managed_sessions">[]> {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const edges = MANAGED_ROW_AGES_DAYS.map((days) => today - days * DAY_MS);
  const ranges = await Promise.all([undefined, ...edges].map((from, i) => ctx.db
    .query("managed_sessions")
    .withIndex("by_user_id", (q: any) => {
      const mine = q.eq("user_id", userId);
      const after = from === undefined ? mine : mine.gte("_creationTime", from);
      return edges[i] === undefined ? after : after.lt("_creationTime", edges[i]);
    })
    .collect()));
  return ranges.flat();
}
