/**
 * What `cast devices` lists, by the same rules as the web's machine menus:
 * team machines out of service (listedMachines) stay out unless asked for, and
 * rows are named so no two read the same (listedDeviceNames). Your own
 * machines all stay, marked inactive, since `cast devices rm` is where they go.
 */
import { listedDeviceNames, listedMachines } from "@codecast/shared/contracts";

type Row = Parameters<typeof listedDeviceNames>[0][number] & Parameters<typeof listedMachines>[0][number];

export function deviceListView<T extends Row>(own: readonly T[], team: readonly T[], opts: { all?: boolean; now?: number } = {}) {
  const shownTeam = opts.all ? [...team] : listedMachines(team, null, opts.now ?? Date.now());
  return {
    team: shownTeam,
    hiddenTeam: team.length - shownTeam.length,
    names: listedDeviceNames([...own, ...shownTeam]),
  };
}
