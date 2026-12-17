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
import { listedDeviceNames } from "@codecast/shared/contracts";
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
 * (listedDeviceNames): a hostname where names collide, a short machine id where
 * the hostname collides too.
 */
export function teamRowNames(own: readonly Device[], team: readonly Device[]): Map<string, { name: string; host?: string }> {
  const names = listedDeviceNames([...own, ...team]);
  return new Map(team.map((d) => [d.device_id, names.get(d.device_id)!]));
}
