// Which sessions a bulk move, or the Migration page, can choose from.
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import type { Id } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { busiestRows, listLiveManagedSessions } from "./liveSessions";
import { settledDone } from "./prioritySessionState";
import { closedByPerson } from "./sessionMigrationPlan";

// Convex fails a function past 4,096 calls, and each live session outside the
// per-device windows costs one here and up to five more when its move is judged
// (sessionMigrations.movabilityFacts). A selector judges only what it matched
// (MAX_BATCH_ROWS at most), so it can look at more.
export const LIVE_CANDIDATES = 600;
export const SELECTOR_LIVE_CANDIDATES = 1_500;

/** How long a session counts as live after its last heartbeat here, and how far before a machine went down its workers count as at work. */
const RECENT_MS = 24 * 60 * 60 * 1000;

/** What a machine's sessions got from the server in the hour after its last beat still counts as from before it went down. */
const DOWN_SLACK_MS = 60 * 60 * 1000;

/** Rows read to find what was at work on the machines that are down: at most this many for one, and for all of them. */
const DOWN_READS = 1_500;
const ALL_DOWN_READS = 6_000;

/** Why a session past those caps stays where it is. */
export const UNCHECKED_REASON = "too many live sessions to check at once; move it by name";

/**
 * The live, movable-in-principle sessions of a user, by owner device: every
 * conversation each device owns (plus the unowned ones) that has not ended or
 * been killed or closed, and every live session's conversation, subagents included (a
 * worker with its own process moves on its own; heldReason says which).
 * An offline machine reports nothing live, so its workers count by their own
 * rows: those active in the day before it went down, however many newer
 * sessions it holds. One that finished before that, or whose last word was done, is left out, since a bulk move starts all
 * it takes; by name it still moves.
 * Bounded per device so a long history stays one small pass. Shared by the web
 * roster and the CLI selectors. A live session past `cap` is returned unread,
 * as `{ _id, unchecked: true }`, so no caller mistakes a cut list for all of it.
 */
export async function collectMigrationCandidates(
  ctx: { db: any },
  userId: Id<"users">,
  devices: Array<{ device_id: string; last_seen?: number }>,
  opts: { cap?: number; only?: ReadonlySet<string> } = {},
): Promise<any[]> {
  const now = Date.now();
  const out: any[] = [];
  // Every conversation judged so far, kept or not: a live one is not read twice.
  const seen = new Set<string>();
  const over = (c: any) => c.status === "completed" || c.inbox_killed_at || closedByPerson(c);
  const down = new Map(devices.filter((d) => d.last_seen !== undefined && now - d.last_seen >= DEVICE_ONLINE_MS).map((d) => [d.device_id, d.last_seen!]));
  const doneOnDown = (c: any) => !!c.is_subagent && down.has(c.owner_device_id) && settledDone(c);
  const judge = (c: any, wentDownAt: number | undefined): boolean => {
    const left = over(c) || doneOnDown(c);
    const wasAtWork = wentDownAt !== undefined && !runsInParentProcess(c) && (c.updated_at ?? c._creationTime) >= wentDownAt - RECENT_MS;
    const listed = !c.is_subagent || wasAtWork;
    if (left || listed) seen.add(String(c._id));
    return !left && listed;
  };
  for (const device of [...devices, undefined]) {
    const wentDownAt = device ? down.get(device.device_id) : undefined;
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_owner_device", (q: any) => q.eq("user_id", userId).eq("owner_device_id", device?.device_id))
      .order("desc")
      .take(300);
    for (const c of rows) if (judge(c, wentDownAt)) out.push(c);
  }
  // What was at work on a machine when it went down, but is older than its newest 300, is found by when it was last
  // active. No heartbeat is left to find it by: the reaper deletes those within hours (managedSessions). Each one kept
  // costs the same calls to judge as a live session, so they share its cap. The machine that went down last comes first.
  let room = opts.cap ?? LIVE_CANDIDATES;
  let reads = ALL_DOWN_READS;
  for (const [deviceId, wentDownAt] of [...down].sort((a, b) => b[1] - a[1])) {
    const limit = Math.min(DOWN_READS, reads);
    const rows = limit > 0 ? await ctx.db
      .query("conversations")
      .withIndex("by_user_status_updated", (q: any) =>
        q.eq("user_id", userId).eq("status", "active").gte("updated_at", wentDownAt - RECENT_MS).lte("updated_at", wentDownAt + DOWN_SLACK_MS))
      .order("desc")
      .take(limit) : [];
    reads -= rows.length;
    if (rows.length === limit) console.warn(`migration candidates: only the ${limit} sessions last active before ${deviceId.slice(0, 8)} went down were looked at`);
    for (const c of rows) {
      if (c.owner_device_id !== deviceId || seen.has(String(c._id)) || (opts.only && !opts.only.has(String(c._id)))) continue;
      if (!judge(c, wentDownAt)) continue;
      out.push(room > 0 ? c : { _id: c._id, updated_at: c.updated_at, unchecked: true });
      if (room > 0) room--;
    }
  }
  // The per-device window is the newest 300 by creation, and a machine running
  // spawned workers and workflow steps creates that many in a day, so a session
  // live since yesterday falls out of it. Every live session's conversation is a
  // candidate whatever its age, running ones read first.
  const older = [];
  for (const s of await listLiveManagedSessions(ctx, userId, { aliveMs: RECENT_MS })) {
    const id = String(s.conversation_id ?? "");
    if (!id || seen.has(id) || (opts.only && !opts.only.has(id))) continue;
    seen.add(id);
    older.push(s);
  }
  const ranked = busiestRows(older, older.length);
  for (const s of ranked.slice(0, room)) {
    const c = await ctx.db.get(s.conversation_id);
    if (!c || c.user_id !== userId || over(c) || doneOnDown(c)) continue;
    out.push(c);
  }
  for (const s of ranked.slice(room)) out.push({ _id: s.conversation_id, updated_at: s.hibernated_at ?? s.last_heartbeat, unchecked: true });
  return out;
}
