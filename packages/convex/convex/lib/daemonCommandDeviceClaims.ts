import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { canReleaseCommandClaim, decideDeviceClaim, usesDeviceClaim } from "./daemonCommandClaim";

// A broadcast's lease lives in the claiming device's own daemon_command_claims
// row (daemonCommandClaimsSchema.ts), so machines claiming the same kill_session
// at once never write the same document. The command row is read, never written.
export async function claimBroadcastCommand(
  ctx: MutationCtx,
  command: Doc<"daemon_commands">,
  claimer: { bootId: string; deviceId: string },
  now: number,
  release: boolean,
): Promise<{ claimed: boolean; released?: boolean; reason?: string }> {
  const deviceClaim = await ctx.db
    .query("daemon_command_claims")
    .withIndex("by_command_device", (q) => q.eq("command_id", command._id).eq("device_id", claimer.deviceId))
    .first();

  if (release) {
    if (deviceClaim && command.executed_at === undefined && deviceClaim.boot_id === claimer.bootId) {
      await ctx.db.delete(deviceClaim._id);
      return { claimed: false, released: true };
    }
    // A hold this process wrote on the row before the rows existed.
    if (canReleaseCommandClaim(command, claimer)) {
      await ctx.db.patch(command._id, { claimed_by: undefined, claimed_at: undefined, claimed_device: undefined });
      return { claimed: false, released: true };
    }
    return { claimed: false, released: false, reason: "not_holder" };
  }

  const decision = decideDeviceClaim(command, deviceClaim, claimer, now);
  if (decision !== "grant") return { claimed: false, reason: decision };

  if (deviceClaim) {
    await ctx.db.patch(deviceClaim._id, { boot_id: claimer.bootId, claimed_at: now });
  } else {
    await ctx.db.insert("daemon_command_claims", {
      user_id: command.user_id,
      command_id: command._id,
      device_id: claimer.deviceId,
      boot_id: claimer.bootId,
      claimed_at: now,
    });
  }
  // This device's holds on commands past their TTL answer nothing any more:
  // no daemon is offered those commands again. Only this device's daemons
  // touch this range, so the prune never contends with another machine.
  const stale = await ctx.db
    .query("daemon_command_claims")
    .withIndex("by_user_device_claimed", (q) =>
      q.eq("user_id", command.user_id).eq("device_id", claimer.deviceId).lt("claimed_at", now - DAEMON_COMMAND_TTL_MS),
    )
    .take(8);
  for (const row of stale) await ctx.db.delete(row._id);
  return { claimed: true };
}

// The broadcasts another daemon on the claimer's own machine holds: offering
// them again would run a kill_session twice on one machine.
export async function heldByOtherDaemons(
  ctx: QueryCtx,
  commands: Doc<"daemon_commands">[],
  claimer: { bootId: string; deviceId: string },
  now: number,
  ttlMs: number,
): Promise<Set<string>> {
  const held = new Set<string>();
  for (const c of commands) {
    if (now - c._creationTime >= ttlMs || !usesDeviceClaim(c, claimer)) continue;
    const deviceClaim = await ctx.db
      .query("daemon_command_claims")
      .withIndex("by_command_device", (q) => q.eq("command_id", c._id).eq("device_id", claimer.deviceId))
      .first();
    if (deviceClaim && decideDeviceClaim(c, deviceClaim, claimer, now) === "held_by_other") held.add(c._id);
  }
  return held;
}
