import type { RoutingPool } from "@codecast/shared/contracts";

/** What a registry entry says of a machine a pool added to itself. */
export interface PoolHost {
  /** Launched by autoscale (cloud/hostHeadroom): counts against the template's max_extra. */
  autoscaled?: boolean;
  /** The pool this machine is being added to, until it is ready and filed there (cloud/grow.ts). */
  growing?: RoutingPool;
}
