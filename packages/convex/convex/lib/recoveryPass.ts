// One recovery pass answers for every check that was already due when it
// started. A fleet that parks together books a check per session, and when the
// scheduler runs behind they come due together: each read hundreds of rows the
// heartbeats and message syncs keep rewriting, so most lost their commit,
// retried, and held the scheduler's slots. One such burst put every scheduled
// job 11 minutes behind (2026-12-21). The mark is a row of its own, read before
// anything else, so a covered check commits on one small read. Only passes
// write it, never the message or heartbeat paths, whose writes would contend.
import type { Doc, Id } from "../_generated/dataModel";
import { blockedAt, earliestUsageResetAt, THROTTLE_CONTINUE_BATCH, THROTTLE_CONTINUE_SPACING_MS } from "../ccAccountsShared";
import { DAEMON_COMMAND_TTL_MS, isUsageExhausted, type CcUsage } from "@codecast/shared/contracts";
import { hasModelRoom } from "./modelRoom";
import { LATE_MS } from "./optionalWork";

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

/**
 * How many stopped sessions to wake together and how long to wait before the next group, from how late scheduled jobs
 * start (jobLagMs; null when nothing measured it). Every woken session books jobs of its own, so while jobs are late,
 * by the limit that also leaves optional work out, one wakes at a time. It never stops altogether (ct-120879).
 */
export function wakePace(lagMs: number | null): { batch: number; spacing: number } {
  return lagMs !== null && lagMs > LATE_MS
    ? { batch: 1, spacing: LATE_MS }
    : { batch: THROTTLE_CONTINUE_BATCH, spacing: THROTTLE_CONTINUE_SPACING_MS };
}

/**
 * The time the next group of a person's stopped sessions may be woken, at `after` or later. All their machines share
 * one line, so a reset that frees sessions on twenty hosts wakes them at one pace and not at twenty. Three kinds of
 * session do not wait in it: the first one of each machine, which tests the account; a session a person waits for
 * (wakeRank 0); and the others in a group that such a session leads. A machine still wakes one group at a time, so a
 * hundred sessions that people started on twenty hosts go out in up to twenty groups at once.
 * Times taken while jobs ran late can lie far ahead, so once the gap has halved the line starts again from `after`.
 */
export async function reserveWake(ctx: { db: any }, userId: Id<"users">, after: number, spacing: number): Promise<number> {
  const row = await readRecoveryPass(ctx, { user_id: userId });
  const at = (row?.wake_spacing ?? 0) >= 2 * spacing ? after : Math.max(after, row?.next_wake_at ?? 0);
  const next = { next_wake_at: at + spacing, wake_spacing: spacing };
  if (row) await ctx.db.patch(row._id, next);
  else await ctx.db.insert("recovery_passes", { user_id: userId, started_at: 0, ...next });
  return at;
}

/** The staged limit release a machine has under way, as the clients read it (blockedForPerson). */
export function releaseInFlight(state: Doc<"devices">["cc_auto_switch_state"]): { ids: Id<"conversations">[]; since: number; next_at: number } | undefined {
  const probe = state?.limit_probe;
  if (!probe?.staged?.length || !state?.throttle_check_at) return undefined;
  return { ids: probe.staged, since: probe.at, next_at: state.throttle_check_at };
}

export type RecoveryDelivery = {
  sentIds: Id<"conversations">[];
  restartIds?: Map<Id<"conversations">, Id<"daemon_commands">>;
};
type Park = Doc<"conversations">;
type Account = { email?: string; usage?: CcUsage | null };
type Turn = NonNullable<Doc<"recovery_passes">["turns"]>[number];

// An independent check can retry a skipped send. The follow-ups it books
// share a start time so a row that cannot move yields to the next batch.
// A queued command needs stronger evidence, even after its TTL has elapsed.
// `heldSince`: when the person picked the account the fleet is on. The turns
// since then outlive their park, so a session it refuses again is known.
export function recoveryTurns(pass: Doc<"recovery_passes"> | null, now: number, claude?: Account, codex?: Account, heldSince?: number) {
  const turns = new Map(pass?.turns?.map((t) => [t.id, t]));
  const accountFor = (c: Park) => c.agent_type === "codex" ? codex : claude;
  const eligible = (c: Park, started?: number) => {
    const t = turns.get(c._id);
    if (!t || t.at < blockedAt(c)) return true;
    if (t.reset_at && t.reset_at <= now) return true;
    if (started !== undefined && t.at >= started) return false;
    if (t.skipped) return true;
    const active = accountFor(c);
    if (t.account && active?.email && t.account !== active.email) return true;
    return c.agent_type !== "codex" && isUsageExhausted(active?.usage, now);
  };
  // Only a confirmed expiry proves that a restart never ran. Read each
  // command once even when it covered a whole batch.
  async function candidates(ctx: { db: any }, parks: Park[], started?: number) {
    const expired = new Map<Id<"daemon_commands">, Promise<boolean>>();
    const ready = await Promise.all(parks.map(async (c) => {
      if (eligible(c, started)) return true;
      const t = turns.get(c._id);
      if (!t?.command_id || now - t.at < DAEMON_COMMAND_TTL_MS || (started !== undefined && t.at >= started)) return false;
      const id = t.command_id;
      if (!expired.has(id)) expired.set(id, ctx.db.get(id).then((cmd: Doc<"daemon_commands"> | null) => cmd?.error === "expired_ttl"));
      return expired.get(id);
    }));
    return parks.filter((_, i) => ready[i]);
  }
  // A staged release checks only whether this probe already sent the row.
  const waiting = (c: Park, since: number) => (turns.get(c._id)?.at ?? -1) < since || blockedAt(c) > since;
  /** Continued under the person's hold already: parked again, it was refused. */
  const triedUnderHold = (c: Park) => {
    const t = turns.get(c._id);
    return heldSince !== undefined && !!t && !t.skipped && t.at >= heldSince;
  };
  const recoveredModel = (c: Park, family: string) => {
    const t = turns.get(c._id);
    return !!t?.reset_at && t.at >= blockedAt(c) && t.reset_at <= now &&
      (!c.cc_account || c.cc_account_auto) && hasModelRoom(claude?.usage, family, now);
  };
  async function record(ctx: { db: any }, blocked: Park[], considered: Park[], delivery: RecoveryDelivery, target?: Account) {
    if (!pass || !considered.length) return;
    const stopped = new Set(blocked.map((c) => c._id));
    const sent = new Set(delivery.sentIds);
    for (const [id, t] of turns) if (!stopped.has(id) && (heldSince === undefined || t.at < heldSince)) turns.delete(id);
    for (const c of considered) {
      const account = target ?? accountFor(c);
      const turn: Turn = {
        id: c._id, at: now, account: account?.email,
        reset_at: account && earliestUsageResetAt([account], now),
      };
      if (!sent.has(c._id)) turn.skipped = true;
      // A replacement never earns another expiry retry in the same window.
      if (eligible(c)) turn.command_id = delivery.restartIds?.get(c._id);
      turns.set(c._id, turn);
    }
    await ctx.db.patch(pass._id, { turns: [...turns.values()] });
  }
  return { candidates, waiting, triedUnderHold, recoveredModel, record };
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
