import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { poolRunway, type ProviderPool, type Runway } from "@codecast/shared/contracts/accountRunway";
import { useCoarseNow } from "./useCoarseNow";
import { useStoredQuery } from "./useStoredQuery";

export type PoolRunway = { pool: ProviderPool; runway: Runway };

/** The person's Claude and Codex accounts, and when each pool runs out as of
 *  now. Asked again each minute: the query reads every machine's row, which
 *  moves on each heartbeat, and the stored readings move every 15 minutes. */
export function useAccountRunways(): { pools: PoolRunway[]; now: number } {
  const { data } = useStoredQuery(api.usageHistory.pool, {}, { every: 60_000 });
  const now = useCoarseNow(60_000);
  const pools = useMemo(() => (data ?? []).map((pool) => ({ pool, runway: poolRunway(pool, now) })), [data, now]);
  return { pools, now };
}
