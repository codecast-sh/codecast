// Which sessions a bulk move, or the Migration page, can choose from.
import { machineHoldRow } from "@codecast/shared/contracts";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import type { Id } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { busiestRows, listLiveManagedSessions } from "./liveSessions";
import { settledDone } from "./prioritySessionState";
import { leaveRefusal } from "./machineChange";
import { closedByPerson } from "./sessionMigrationPlan";

// Convex fails a function past 4,096 calls, and each live session outside the
// per-device windows costs one here and up to five more when its move is judged
// (sessionMigrations.movabilityFacts). A selector judges only what it matched
// (MAX_BATCH_ROWS at most), so it can look at more.
export const LIVE_CANDIDATES = 600;
export const SELECTOR_LIVE_CANDIDATES = 1_500;

/** How long a session counts as live after its last heartbeat here, and how far before a machine went down its workers count as at work. */
const RECENT_MS = 24 * 60 * 60 * 1000;

/** Rows read past the newest 300 of the machines that are down: at most this many for one, and for all of them. */
export const DOWN_READS = 1_500;
const ALL_DOWN_READS = 4_500;

/** Why a session past those caps stays where it is. */
export const UNCHECKED_REASON = "too many live sessions to check at once; move it by name";

/** Why sessions older than the ones read of a machine stay where they are. */
const UNREAD_REASON = "it has too many sessions to look through at once; move an older one by name";

/**
 * The live, movable-in-principle sessions of a user, by owner device: every
 * conversation each device owns (plus the unowned ones) that has not ended or
 * been killed or closed, and every live session's conversation, subagents included (a
 * worker with its own process moves on its own; heldReason says which).
 * An offline machine reports nothing live, so its workers count by their own
 * rows: those active in the day before it went down, however many newer
 * sessions it holds. One that finished before that, or whose last word was done, is left out, since a bulk move starts all
 * it takes; by name it still moves. Past the newest 300 of such a machine that
 * holds for every session, not only workers: old settled ones are history.
 * Bounded per device so a long history stays one small pass. Shared by the web
 * roster and the CLI selectors. A live session past `cap` is returned unread,
 * as its `_id` with the reason in `unchecked`, and a machine whose list was cut
 * gets such a row too, so no caller mistakes a cut list for all of it.
 */
export async function collectMigrationCandidates(
  ctx: { db: any },
  userId: Id<"users">,
  devices: Array<{ device_id: string; last_seen?: number; label?: string; display_name?: string; reserved_for?: string; cloud_host?: { instance_id?: string } | null }>,
  opts: { cap?: number; only?: ReadonlySet<string> } = {},
): Promise<any[]> {
  const now = Date.now();
  const out: any[] = [];
  // Every conversation judged so far, kept or not: a live one is not read twice.
  const seen = new Set<string>();
  const over = (c: any) => c.status === "completed" || c.inbox_killed_at || closedByPerson(c);
  const down = new Map(devices.filter((d) => d.last_seen !== undefined && now - d.last_seen >= DEVICE_ONLINE_MS).map((d) => [d.device_id, d.last_seen!]));
  const doneOnDown = (c: any) => !!c.is_subagent && down.has(c.owner_device_id) && settledDone(c);
  // The machines that hold more than the 300 rows read of each first.
  const full = new Set<string>();
  const judge = (c: any, wentDownAt: number | undefined): boolean => {
    const left = over(c) || doneOnDown(c);
    const wasAtWork = wentDownAt !== undefined && !runsInParentProcess(c) && (c.updated_at ?? c._creationTime) >= wentDownAt - RECENT_MS;
    const listed = !c.is_subagent || wasAtWork;
    if (left || listed) seen.add(String(c._id));
    return !left && listed;
  };
  // Read together: one after another, a busy person's list ran past the time Convex gives a query.
  const windows = await Promise.all([...devices, undefined].map(async (device) => ({ device, rows: await ctx.db
    .query("conversations")
    .withIndex("by_owner_device", (q: any) => q.eq("user_id", userId).eq("owner_device_id", device?.device_id))
    .order("desc")
    .take(300) })));
  for (const { device, rows } of windows) {
    const wentDownAt = device ? down.get(device.device_id) : undefined;
    if (device && rows.length === 300) full.add(device.device_id);
    for (const c of rows) if (judge(c, wentDownAt)) out.push(c);
  }
  // What was at work on a machine when it went down can be older than its newest 300, and no heartbeat is left to find
  // it by: the reaper deletes those within hours (managedSessions). So that machine's other active rows are read too, by
  // the machine, or a busier one would use up the limit. Each one kept costs the same calls to judge as a live session,
  // so they share its cap. The machine that went down last comes first, and one not read to its end says so in a row of
  // its own. Nothing leaves a held machine, so its older rows are not looked for.
  let room = opts.cap ?? LIVE_CANDIDATES;
  let reads = ALL_DOWN_READS;
  for (const device of devices.filter((d) => full.has(d.device_id) && down.has(d.device_id) && !leaveRefusal(machineHoldRow(d, devices))).sort((a, b) => b.last_seen! - a.last_seen!)) {
    const limit = Math.min(DOWN_READS, reads);
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_owner_device_status", (q: any) => q.eq("user_id", userId).eq("owner_device_id", device.device_id).eq("status", "active"))
      .order("desc")
      .take(limit + 1);
    reads -= Math.min(limit, rows.length);
    for (const c of rows.slice(0, limit)) {
      if (seen.has(String(c._id)) || (opts.only && !opts.only.has(String(c._id)))) continue;
      // Left unseen, so one that still has a heartbeat is found by it below.
      if ((c.updated_at ?? c._creationTime) < device.last_seen! - RECENT_MS || settledDone(c)) continue;
      if (!judge(c, device.last_seen)) continue;
      out.push(room > 0 ? c : { _id: c._id, updated_at: c.updated_at, owner_device_id: device.device_id, unchecked: UNCHECKED_REASON });
      if (room > 0) room--;
    }
    if (rows.length > limit) {
      const name = device.display_name ?? device.label ?? "this machine";
      out.push({ _id: `older:${device.device_id}`, short_id: "older", title: `Older sessions on ${name}`, owner_device_id: device.device_id, updated_at: 0, unchecked: UNREAD_REASON });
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
  for (const c of await Promise.all(ranked.slice(0, room).map((s) => ctx.db.get(s.conversation_id)))) {
    if (!c || c.user_id !== userId || over(c) || doneOnDown(c)) continue;
    out.push(c);
  }
  for (const s of ranked.slice(room)) out.push({ _id: s.conversation_id, updated_at: s.hibernated_at ?? s.last_heartbeat, unchecked: UNCHECKED_REASON });
  return out;
}
