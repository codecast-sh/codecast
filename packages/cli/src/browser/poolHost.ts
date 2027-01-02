import type { RoutingPool } from "@codecast/shared/contracts";

/** What a registry entry says of a machine a pool added to itself. */
export interface PoolHost {
  /** Launched by autoscale (cloud/hostHeadroom): counts against the template's max_extra. */
  autoscaled?: boolean;
  /** The pool this machine is being added to, until it is ready and filed there (cloud/grow.ts). */
  growing?: RoutingPool;
}

/** What a machine's first registry entry says of this, written before its setup starts so an interrupted one is known for what it is. */
export const poolFields = (o: { autoscaled?: boolean; poolTeam?: string; poolName?: string }): PoolHost =>
  ({ ...(o.autoscaled ? { autoscaled: true } : {}), ...(o.poolTeam && o.poolName ? { growing: { team: o.poolTeam, name: o.poolName } } : {}) });
