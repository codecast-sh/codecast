/**
 * Which machines Settings > Machines offers to clean up.
 *
 * Kept pure, and out of the page, so the rule is testable. The server has the
 * final word on each removal (devices.performRemoveDevices refuses an online
 * machine); this only decides what the page offers.
 */
import { machineOutOfService, type CloudHostReport } from "@codecast/shared/contracts";

export { STALE_MACHINE_MS } from "@codecast/shared/contracts";

export type RemovableMachine = {
  device_id: string;
  online: boolean;
  last_seen: number;
  is_remote?: boolean;
  platform?: string;
  cloud_host?: CloudHostReport | null;
  reserved_for?: string | null;
};

/** An online machine lists itself again on its next heartbeat, so removing it
 *  would read as a removal that did not stick. A reservation exists only on the
 *  machine's row, so a reserved one stays until its reservation is lifted. */
export function canRemoveMachine(d: RemovableMachine): boolean {
  return !d.online && !d.reserved_for?.trim();
}

/**
 * The cleanup group: removable and out of service (machineOutOfService, the
 * same rule that keeps a machine out of the pickers): gone quiet, or a cloud
 * host whose instance is gone. A cloud box that is merely asleep is never
 * swept up with the dead laptops.
 */
export function isStaleMachine<T extends RemovableMachine>(d: T, now: number, roster: T[] = [d]): boolean {
  return canRemoveMachine(d) && machineOutOfService(d, roster, now);
}

/** `waited` holds the machines sessions wait on: they stay current however long
 *  they have been off, because removing one would drop its waiting sessions. */
export function splitStaleMachines<T extends RemovableMachine>(devices: T[], now: number, waited: ReadonlySet<string> = new Set()): { current: T[]; stale: T[] } {
  const current: T[] = [];
  const stale: T[] = [];
  for (const d of devices) (!waited.has(d.device_id) && isStaleMachine(d, now, devices) ? stale : current).push(d);
  return { current, stale };
}
