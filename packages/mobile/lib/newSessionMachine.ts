// The machines the phone offers: where the new session sheet starts a session, and where a running one can move.
import { compareMachineChips, teamMachines } from '@codecast/shared/contracts';
import { defaultMachineId, everydayMachines, type MachineCandidate } from '@codecast/web/lib/machinePicker';

type SheetMachine = MachineCandidate & Parameters<typeof compareMachineChips>[0] & Parameters<typeof everydayMachines>[0][number];

/**
 * `picked` is the hand pick; `intended` the machine the person's saved default
 * or last pick names (intendedMachineId). The one the session resolves to is
 * always in `devices`, a dedicated worker included, so the Machine row names
 * where it runs. The default stays listed beside a pick, so it can be chosen again.
 * `team` is the folder's: another team's pools and shared machines are not offered.
 * `pool` says the pick is the member a chosen pool gave.
 */
export function newSessionMachine<T extends SheetMachine>(
  roster: T[],
  opts: { picked: string | null; intended: string | null; projectPath: string; team?: string | null; pool?: boolean },
) {
  const offered = teamMachines(roster, opts.team, [opts.picked, opts.intended]);
  const defaultDeviceId = opts.intended ?? defaultMachineId(offered, { ownerDeviceId: null, projectPath: opts.projectPath.trim() || null });
  const selectedDeviceId = opts.picked ?? defaultDeviceId;
  // listDevices is last_seen-sorted; chips hold still instead.
  const devices = everydayMachines(offered, [selectedDeviceId, defaultDeviceId]).sort(compareMachineChips);
  return {
    defaultDeviceId,
    devices,
    selectedDeviceId,
    selectedDevice: devices.find((d) => d.device_id === selectedDeviceId),
    // A machine the person's default or last pick names is intent, so it is
    // stamped like a pick; a heuristic default is left to routing.
    // A pool's member is stamped even when it is the default: the pool rides with it.
    targetDeviceId: (opts.picked && (opts.pool || opts.picked !== defaultDeviceId) ? opts.picked : opts.intended) ?? undefined,
  };
}

/** The machines the assignment sheet lists for a running session: the everyday ones, and always the one it is on. */
export function sessionMoveMachines<T extends Parameters<typeof everydayMachines>[0][number] & { is_remote: boolean; online: boolean }>(
  roster: T[],
  currentDeviceId: string | null | undefined,
  team?: string | null,
): T[] {
  return everydayMachines(teamMachines(roster, team, [currentDeviceId]), currentDeviceId ?? null).sort(
    (a, b) => Number(a.is_remote) - Number(b.is_remote) || Number(b.online) - Number(a.online) || b.last_seen - a.last_seen,
  );
}
