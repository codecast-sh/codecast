import { deviceWakesOnUse, isReservedDevice } from "./cloudPlacement";

export type RoutingPool = { team: string; name: string };
type Member = {
  device_id: string;
  routing_teams?: string[];
  bot_name?: string | null;
  team_id?: string;
  routing_pool?: RoutingPool | null;
  reserved_for?: string | null;
  line_host?: boolean;
  line_slots?: readonly unknown[];
  infrastructure?: boolean;
  is_remote?: boolean;
  platform?: string;
  online?: boolean;
};

export function samePool(a?: RoutingPool | null, b?: RoutingPool | null) {
  return a?.team === b?.team && a?.name === b?.name;
}

/** Whether a pool may send work here. A machine below the minimum CLI version still counts: every release raises the minimum, and the pool would stand empty until each machine updated. */
export function routableMember(d: Member) {
  return !d.infrastructure && !d.line_host && !d.line_slots?.length && !isReservedDevice(d);
}

/** The machines a team's sessions may be offered: none in another team's pool, and shared ones only from that team. Which kinds of machine a picker shows is everydayMachines' call. */
export function teamMachines<T extends Member>(rows: T[], team: string | null | undefined, keep: (string | null | undefined)[] = []) {
  return rows.filter(d => keep.includes(d.device_id) ||
    ((d.bot_name === undefined || (!!team && (d.routing_teams?.includes(team) ?? d.team_id === team))) &&
      (!d.routing_pool || d.routing_pool.team === team)));
}

type Load = { freeGb: number; busy: boolean; tight: boolean };
export function poolChoices<T extends Member>(rows: T[], loads?: ReadonlyMap<string, Load>, exclude?: string | null) {
  const groups = new Map<string, T[]>();
  for (const d of rows) {
    if (!d.routing_pool || !routableMember(d) || d.device_id === exclude || (!d.online && !deviceWakesOnUse(d))) continue;
    const key = JSON.stringify([d.routing_pool.team, d.routing_pool.name]);
    const group = groups.get(key) ?? [];
    group.push(d);
    groups.set(key, group);
  }
  return Array.from(groups, ([key, members]) => ({
    key, name: members[0]!.routing_pool!.name, members,
    pick(random = Math.random) {
      const score = (d: T) => {
        const load = loads?.get(d.device_id);
        if (!d.online) return 1;
        if (!load) return 2;
        return load.busy || load.tight ? 0 : 3;
      };
      const best = Math.max(...members.map(score));
      const ready = members.filter(d => score(d) === best);
      return ready[Math.floor(random() * ready.length)]!;
    },
  }));
}

/**
 * Where automatic placement may take a session whose machine is `ownerId`.
 * A session on a machine of its own team's pool stays in that pool. Any other
 * session may use its team's pools and the machines in no pool, never another
 * team's. A machine the person named is binding, so this never refuses it.
 * `elsewhere` are the machines of every other pool: hosts autoscale added
 * there do not count toward this pool's cap, while one in no pool yet does.
 */
export function placementScope<T extends Member>(rows: readonly T[], ownerId: string | null | undefined, team: string | null | undefined) {
  const owned = rows.find((d) => d.device_id === ownerId)?.routing_pool;
  const pool = owned && owned.team === team ? owned : null;
  const inScope = (d: T) => (pool ? samePool(d.routing_pool, pool) : !d.routing_pool || d.routing_pool.team === team);
  return {
    pool,
    eligible: rows.filter((d) => inScope(d) && routableMember(d)).map((d) => d.device_id),
    elsewhere: rows.filter((d) => d.routing_pool && !samePool(d.routing_pool, pool)).map((d) => d.device_id),
  };
}
