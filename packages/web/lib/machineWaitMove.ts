/**
 * Pure move-target ranking for sessions stuck on an offline, overloaded, or
 * stalled machine (components/StuckMachineLaneRow). Filters out retired/CI
 * machines, checks planBulkMove so only server-accepted moves are enabled,
 * scores by checkout overlap, penalizes targets that are themselves stuck or
 * overloaded, and never auto-selects a reserved, line, team, or stuck host.
 */
import { deviceServesPath, isCiReservation, isReservedDevice, listedMachines } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import type { Device } from "./deviceRow";
import { planBulkMove } from "./bulkMovePlan";
import type { EligibilityReasonCode } from "./migrationPlan";
import { repoName, wakesOnUse } from "./machinePicker";
import { machineWaitReason, type MachineWaitReason } from "./machineWait";

export type MoveTargetOption = {
  device: Device;
  movableCount: number;
  skippedCount: number;
  checkoutMatches: number;
  reserved: boolean;
  /** True when this machine belongs to the team / a teammate rather than the viewer's own account. */
  isTeam: boolean;
  /** Non-null if this destination machine currently has its own stuck queue or overload. */
  stuckReason: MachineWaitReason | null;
  /** Short badge tag for why moving here is disabled (derived from EligibilityReasonCode). */
  disabledReason: string | null;
  /** Full human sentence for hover tooltip when disabled. */
  disabledDetail: string | null;
};

function sessionMatchesDevice(session: { git_root?: string | null; project_path?: string | null }, device: Device): boolean {
  const path = session.git_root || session.project_path;
  if (!path || !device.local_project_roots?.length) return false;
  if (deviceServesPath(device, [path])) return true;
  const repo = repoName(path).toLowerCase();
  return device.local_project_roots.some((r) => repoName(r).toLowerCase() === repo);
}

function disabledTagForCode(code: EligibilityReasonCode | undefined, targetUsable: boolean): string {
  if (!targetUsable) return tActive("offline");
  switch (code) {
    case "cloud_to_cloud": return tActive("cloud→cloud");
    case "source_offline": return tActive("source offline");
    case "target_offline": return tActive("offline");
    case "not_claude": return tActive("Claude only");
    case "migrating": return tActive("migrating");
    case "placing": return tActive("placing");
    case "not_on_cloud": return tActive("needs laptop");
    case "no_online_laptop": return tActive("no laptop online");
    case "held": return tActive("held");
    case "same_device": return tActive("already here");
    case "no_target":
    default: return tActive("unavailable");
  }
}

/** Why none of these machines can take the sessions, or null when one can or there is none. A reason an online machine
 *  gave comes before "offline": the person can see that machine is up, and wants to know what stops it. */
export function moveRefusal(options: readonly Pick<MoveTargetOption, "device" | "movableCount" | "disabledDetail">[]): string | null {
  if (options.length === 0 || options.some((o) => o.movableCount > 0)) return null;
  const online = options.filter((o) => o.device.online);
  const counts = new Map<string, number>();
  for (const { disabledDetail } of online.length ? online : options) if (disabledDetail) counts.set(disabledDetail, (counts.get(disabledDetail) ?? 0) + 1);
  const [said] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
  return said ? said.charAt(0).toUpperCase() + said.slice(1) : null;
}

export function moveTargetsForWait(
  sourceDeviceId: string,
  sessions: readonly any[],
  targets: readonly Device[],
  allDevices: readonly Device[],
  localDeviceId: string | null | undefined,
  now = Date.now(),
  stuckReasons?: ReadonlyMap<string, MachineWaitReason>,
  teamIds?: ReadonlySet<string>,
): { options: MoveTargetOption[]; defaultTarget: Device | null } {
  // Drop long-retired installs and CI boxes (CI boxes hold no user credentials).
  const active = listedMachines([...targets], [], now).filter(
    (d) => d.device_id !== sourceDeviceId && !isCiReservation(d),
  );

  const options: MoveTargetOption[] = [];
  for (const device of active) {
    const isTeam = !!teamIds?.has(device.device_id);
    const plan = planBulkMove([...sessions], device, [...allDevices], { isTeam });
    const movableCount = plan.batch.length + plan.reassign.length;
    const skippedCount = plan.skipped.length;
    const usable = device.online || (device.is_remote && wakesOnUse(device));
    const firstSkip = plan.skipped[0];
    const rawDetail = movableCount > 0 ? null : !usable ? tActive("Machine is offline") : firstSkip?.reason ?? null;
    const disabledReason = movableCount > 0 ? null : disabledTagForCode(firstSkip?.code, usable);
    const checkoutMatches = sessions.reduce((n, s) => n + (sessionMatchesDevice(s, device) ? 1 : 0), 0);
    const reserved = isReservedDevice(device) || !!device.line_host;
    const stuckReason =
      stuckReasons?.get(device.device_id) ??
      (device.online && machineWaitReason(device) === "overloaded" ? "overloaded" : null);
    options.push({
      device,
      movableCount,
      skippedCount,
      checkoutMatches,
      reserved,
      isTeam,
      stuckReason,
      disabledReason,
      disabledDetail: rawDetail,
    });
  }

  const total = Math.max(1, sessions.length);
  const rank = (o: MoveTargetOption): number => {
    const d = o.device;
    let score = 0;
    if (o.movableCount > 0) score += 2000;
    if (o.skippedCount === 0 && o.movableCount > 0) score += 1000;
    // Sink destinations that are themselves stuck or overloaded below healthy targets.
    if (o.stuckReason !== null) score -= 1200;
    // Own machines always outrank team/teammate machines.
    if (o.isTeam) score -= 500;
    // Prefer the machine the user is sitting at right now.
    if (localDeviceId && d.device_id === localDeviceId && d.online) score += 500;
    // Strongly prefer machines that actually have checkouts for these sessions.
    score += Math.round(300 * (o.checkoutMatches / total));
    // Online local with checkouts/roots > online remote > wakeable cloud host.
    if (!d.is_remote && d.online) score += d.local_project_roots.length > 0 ? 150 : 80;
    else if (d.online) score += 120;
    else if (d.is_remote && wakesOnUse(d)) score += 60;
    // Prefer explicitly named machines over raw hostnames (e.g. "Codecast Worker 1" over "6962").
    if (d.display_name?.trim() || d.cloud_host?.name?.trim()) score += 40;
    if (!o.reserved) score += 50;
    return score;
  };

  options.sort(
    (a, b) =>
      rank(b) - rank(a) ||
      b.movableCount - a.movableCount ||
      a.device.device_id.localeCompare(b.device.device_id),
  );

  // Reserved, line, team/teammate, and stuck/overloaded hosts are hand-picks
  // only — never an automatic default.
  const defaultOption = options.find((o) => o.movableCount > 0 && !o.reserved && !o.stuckReason && !o.isTeam);
  return { options, defaultTarget: defaultOption?.device ?? null };
}
