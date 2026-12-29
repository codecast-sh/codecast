// Which sessions a bulk move, or the Migration page, can choose from.
import { isClosedSession } from "@codecast/shared/contracts";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import type { Id } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { busiestRows, listLiveManagedSessions } from "./liveSessions";

// Convex fails a function past 4,096 calls, and each live session outside the
// per-device windows costs one here and up to five more when its move is judged
// (sessionMigrations.movabilityFacts). A selector judges only what it matched
// (MAX_BATCH_ROWS at most), so it can look at more.
export const LIVE_CANDIDATES = 600;
export const SELECTOR_LIVE_CANDIDATES = 1_500;

/** How long a session counts as live after its last heartbeat here, and how far before a machine went down its workers count as at work. */
const RECENT_MS = 24 * 60 * 60 * 1000;

/** Why a session past those caps stays where it is. */
export const UNCHECKED_REASON = "too many live sessions to check at once; move it by name";

/**
 * The live, movable-in-principle sessions of a user, by owner device: every
 * conversation each device owns (plus the unowned ones) that has not ended or
 * been killed or closed, and every live session's conversation, subagents included (a
 * worker with its own process moves on its own; heldReason says which).
 * An offline machine reports nothing live, so its workers count by their own
 * rows: those active in the day before it went down. One that was done by then
 * is left out, as an online machine's is, since a bulk move starts all it takes;
 * by name it still moves.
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
  for (const device of [...devices, undefined]) {
    const wentDownAt = device?.last_seen !== undefined && now - device.last_seen >= DEVICE_ONLINE_MS ? device.last_seen : null;
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_owner_device", (q: any) => q.eq("user_id", userId).eq("owner_device_id", device?.device_id))
      .order("desc")
      .take(300);
    for (const c of rows) {
      const over = c.status === "completed" || c.inbox_killed_at || isClosedSession(c);
      const wasAtWork = wentDownAt !== null && !runsInParentProcess(c) && (c.updated_at ?? c._creationTime) >= wentDownAt - RECENT_MS;
      const listed = !c.is_subagent || wasAtWork;
      if (over || listed) seen.add(String(c._id));
      if (!over && listed) out.push(c);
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
  const cap = opts.cap ?? LIVE_CANDIDATES;
  for (const s of ranked.slice(0, cap)) {
    const c = await ctx.db.get(s.conversation_id);
    if (!c || c.user_id !== userId || c.status === "completed" || c.inbox_killed_at || isClosedSession(c)) continue;
    out.push(c);
  }
  for (const s of ranked.slice(cap)) out.push({ _id: s.conversation_id, updated_at: s.hibernated_at ?? s.last_heartbeat, unchecked: true });
  return out;
}
