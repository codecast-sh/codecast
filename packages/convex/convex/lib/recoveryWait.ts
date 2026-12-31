// conversations.recovery_until: until when codecast vouches that it continues a
// session stopped by a usage limit or a sign-in by itself. The recovery pass
// (accountSwitch.autoSwitchCheck) is the only one that knows: it writes the
// time of its next look, plus slack, on each stop it will act on, and takes the
// word back from each it will not (recovery off, a switch that waits for the
// person's yes, a dead login nothing can replace, a machine that is offline).
// Placement files a vouched stop dormant (shared rowRecoveryWaits). A pass that
// never comes back lets the time run out, and the session needs the person again.
import type { Doc } from "../_generated/dataModel";
import { AUTO_SWITCH_COOLDOWN_MS } from "./recoveryRecord";

/** How far past its next look a pass is believed: paced continues and late jobs fit in it. */
export const RECOVERY_WAIT_SLACK_MS = 30 * 60 * 1000;

type Park = Pick<Doc<"conversations">, "_id" | "agent_type" | "owner_device_id" | "recovery_until">;

/** What one pass learned, filled in as it goes. */
export type RecoveryWaitPass = {
  /** The stops this pass decides on. Unset: it ended before it read them. */
  parks?: Park[];
  /** Those it acts on now or at its next look. Unset: it ended before it decided, so earlier words stand. */
  recoverable?: Park[];
  online?: ReadonlySet<string>;
};

/** Write the pass's word on its stops. Rows already carrying about the same word are left alone. */
export async function stampRecoveryWaits(ctx: { db: any }, pass: RecoveryWaitPass, nextCheckAt: number | undefined, now: number): Promise<void> {
  if (!pass.parks || !pass.recoverable) return;
  const until = Math.max(nextCheckAt ?? 0, now + AUTO_SWITCH_COOLDOWN_MS) + RECOVERY_WAIT_SLACK_MS;
  const vouched = new Set(pass.recoverable.filter((c) => !c.owner_device_id || pass.online?.has(c.owner_device_id)).map((c) => c._id));
  for (const c of pass.parks) {
    if (!vouched.has(c._id)) {
      if (c.recovery_until !== undefined) await ctx.db.patch(c._id, { recovery_until: undefined });
    } else if (Math.abs((c.recovery_until ?? 0) - until) > RECOVERY_WAIT_SLACK_MS / 3) {
      await ctx.db.patch(c._id, { recovery_until: until });
    }
  }
}

/** Run one recovery pass, then write what it learned on the stops it read. */
export async function withRecoveryWaits<T extends object>(ctx: { db: any }, pass: (waits: RecoveryWaitPass) => Promise<T>): Promise<T> {
  const waits: RecoveryWaitPass = {};
  const result = await pass(waits);
  await stampRecoveryWaits(ctx, waits, (result as { next_check_at?: number }).next_check_at, Date.now());
  return result;
}
