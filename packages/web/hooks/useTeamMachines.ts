/**
 * The team machines a running session can continue on: agent boxes and
 * teammates' shared machines (devices.listAgentBoxes), minus any that are the
 * viewer's own. The new-session composer lists the same machines
 * (useSessionMachines); a running session reaches one through the cross-account
 * handoff (devices.performReparentSessionToDevice), so it runs under the
 * machine's account and the viewer stays an owner.
 */
import { useMemo } from "react";
import type { Device } from "../lib/deviceRow";
import { deviceDisplayName, distinctDeviceNames } from "@codecast/shared/contracts";
import { useSettingsData } from "./useSyncSettings";

export type TeamMachine = Device & { bot_name: string | null; runner_name: string | null };

export function teamMachinesOf(boxes: readonly any[] | undefined, own: ReadonlySet<string>): TeamMachine[] {
  return (boxes ?? [])
    .filter((b) => !own.has(b.device_id))
    .map((b) => ({ ...b, local_project_roots: b.local_project_roots ?? [] })) as TeamMachine[];
}

export function useTeamMachines(own: readonly Device[]): TeamMachine[] {
  const { data: boxes } = useSettingsData("agentBoxes");
  return useMemo(() => teamMachinesOf(boxes as any[] | undefined, new Set(own.map((d) => d.device_id))), [boxes, own]);
}

/**
 * The team rows' names, told apart from each other and from your own machines
 * the way your rows are (distinctDeviceNames). Two team machines with the same
 * name and hostname (two agent boxes both "Mac-mini") fall back to a short
 * machine id, so a pick never has to be a guess.
 */
export function teamRowNames(own: readonly Device[], team: readonly Device[]): Map<string, { name: string; host?: string }> {
  const names = distinctDeviceNames([...own, ...team]);
  const label = (d: Device) => { const n = names.get(d.device_id); return `${n?.name ?? deviceDisplayName(d)}|${n?.host ?? ""}`; };
  const counts = new Map<string, number>();
  for (const d of [...own, ...team]) counts.set(label(d), (counts.get(label(d)) ?? 0) + 1);
  return new Map(team.map((d) => {
    const n = names.get(d.device_id) ?? { name: deviceDisplayName(d) };
    return [d.device_id, (counts.get(label(d)) ?? 0) > 1 ? { name: n.name, host: d.device_id.slice(0, 6) } : n];
  }));
}
