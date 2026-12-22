// One recovery pass answers for every check that was already due when it
// started. A fleet that parks together books a check per session, and when the
// scheduler runs behind they come due together: each read hundreds of rows the
// heartbeats and message syncs keep rewriting, so most lost their commit,
// retried, and held the scheduler's slots. One such burst put every scheduled
// job 11 minutes behind (2026-12-21). The mark is a row of its own, read before
// anything else, so a covered check commits on one small read. Only passes
// write it, never the message or heartbeat paths, whose writes would contend.
import type { Doc, Id } from "../_generated/dataModel";
import { blockedAt } from "../ccAccountsShared";

/** How long after a check came due a pass must start to answer for it: long
 *  enough that the write which booked the check has committed. */
export const PASS_COVER_MARGIN_MS = 5_000;

/**
 * Claims the pass for one machine (no device_id: the person's own pass) and
 * returns null if a later pass already covered this check. A check booked
 * for a reset or the end of a cooldown has no `due_at` and always runs.
 */
export async function claimRecoveryPass(
  ctx: { db: any },
  args: { user_id: Id<"users">; device_id?: string; due_at?: number },
  now: number,
): Promise<Doc<"recovery_passes"> | null> {
  const mark = await readRecoveryPass(ctx, args);
  if (mark && args.due_at !== undefined && mark.started_at >= args.due_at + PASS_COVER_MARGIN_MS) return null;
  if (mark) {
    await ctx.db.patch(mark._id, { started_at: now });
    return mark;
  }
  return ctx.db.get(await ctx.db.insert("recovery_passes", { user_id: args.user_id, device_id: args.device_id, started_at: now }));
}

export async function readRecoveryPass(
  ctx: { db: any },
  args: { user_id: Id<"users">; device_id?: string },
): Promise<Doc<"recovery_passes"> | null> {
  return ctx.db
    .query("recovery_passes")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", args.user_id).eq("device_id", args.device_id))
    .first();
}

type Park = Pick<Doc<"conversations">, "_id" | "pending_api_error_at" | "updated_at">;

// A meter refresh says nothing about whether a restart landed. Only a newer
// park on the same conversation makes it eligible again.
export function untriedIn(pass: Doc<"recovery_passes"> | null) {
  const turns = new Map(pass?.turns?.map((t) => [t.id, t.at]));
  return (c: Park) => (turns.get(c._id) ?? -1) < blockedAt(c);
}

// Keep only this incident's rows, bounded by the blocked conversation scan.
export async function recordTurns(
  ctx: { db: any }, pass: Doc<"recovery_passes"> | null, sent: Park[], blocked: Park[], now: number,
) {
  if (!pass || !sent.length) return;
  const stopped = new Set(blocked.map((c) => c._id));
  const turns = new Map(pass.turns?.filter((t) => stopped.has(t.id)).map((t) => [t.id, t.at]));
  for (const c of sent) turns.set(c._id, now);
  await ctx.db.patch(pass._id, { turns: Array.from(turns, ([id, at]) => ({ id, at })) });
}

/**
 * Whether a park belongs to this machine's pass. A host on its own fleet
 * answers for its own Claude parks; everything else (Codex parks included:
 * their logins are per machine and the laptop pass has always run them) stays
 * with the person's pass, the one with no `deviceId`.
 */
export function isPassPark(
  c: Pick<Doc<"conversations">, "agent_type" | "owner_device_id">,
  ownFleetHosts: ReadonlySet<string>,
  deviceId: string | undefined,
): boolean {
  return c.agent_type !== "codex" && !!c.owner_device_id && ownFleetHosts.has(c.owner_device_id)
    ? c.owner_device_id === deviceId
    : !deviceId;
}

/**
 * The parks one pass acts on, at most `cap` per provider since each action
 * serves one provider, and how many it leaves behind. Pass it the parks of one
 * machine that the pass can act on: capping a wider list let one machine's
 * burst, or parks no pass resumes, use up the places of the rest. The pass
 * books its own next check for those left behind, because the checks that came
 * due before it are covered and will not look.
 */
export function capPass<C extends { agent_type?: string }>(parks: C[], cap: number): { taken: C[]; left: number } {
  const codex = parks.filter((c) => c.agent_type === "codex");
  const claude = parks.filter((c) => c.agent_type !== "codex");
  const taken = [...claude.slice(0, cap), ...codex.slice(0, cap)];
  return { taken, left: parks.length - taken.length };
}
