// A line deploy names its machine from the moment a daemon claims its
// `line_deploy` command (ct-112105). Before this the record learned nothing
// about where it ran until a step reported, so a runner that failed before its
// first step left the deploy at requested with machine null, and nobody could
// say which machine had taken it (dp-5862 sat that way for two hours).
//
// A leaf: users.ts (claimDaemonCommand) calls it, and nothing here may import a
// module that defines functions (convex/CLAUDE.md, module load).

import type { Doc } from "../_generated/dataModel";
import { DEPLOY_SHORT_ID_RE } from "@codecast/shared/contracts/deploys";
import { deviceDisplayName } from "@codecast/shared/contracts";

/**
 * The name a machine goes by, as the Devices page reads it (a named cloud host as its name, not its AWS hostname), or
 * its device id when the account has no row for it. deploys.report keeps the first machine a deploy names, so this is
 * the name every line deploy shows.
 */
export function claimMachineName(device: Pick<Doc<"devices">, "label" | "platform" | "is_remote" | "display_name" | "cloud_host"> | null | undefined, deviceId: string): string {
  if (!device) return deviceId;
  return deviceDisplayName({ label: device.label, platform: device.platform, is_remote: device.is_remote, display_name: device.display_name, cloud_host: device.cloud_host }).trim() || deviceId;
}

/**
 * On a granted claim of a `line_deploy` command: write the claiming machine on
 * the deploy it runs. Only an open deploy moves (a closed one keeps the machine
 * that ran it), and `device_id` is filled only when the request did not already
 * name one. Returns the name written, or null when nothing changed.
 */
export async function stampDeployClaim(
  ctx: { db: any },
  command: Pick<Doc<"daemon_commands">, "command" | "args" | "user_id">,
  deviceId: string | undefined,
  now: number,
): Promise<string | null> {
  if (command.command !== "line_deploy" || !deviceId) return null;
  let ref: unknown;
  try {
    ref = command.args ? JSON.parse(command.args).deploy : undefined;
  } catch {
    return null;
  }
  if (typeof ref !== "string" || !DEPLOY_SHORT_ID_RE.test(ref)) return null;
  const d: Doc<"deploys"> | null = await ctx.db.query("deploys").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.toLowerCase())).first();
  if (!d || (d.status !== "requested" && d.status !== "running")) return null;
  const device: Doc<"devices"> | null = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", command.user_id).eq("device_id", deviceId))
    .first();
  const machine = claimMachineName(device, deviceId).slice(0, 200);
  if (d.machine === machine && d.device_id) return null;
  await ctx.db.patch(d._id, { machine, ...(d.device_id ? {} : { device_id: deviceId }), updated_at: now });
  return machine;
}
