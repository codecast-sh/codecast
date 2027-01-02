// The team's shared account pool (convex/accountPool.ts), store-fed. The
// feeder mounts on each surface that shows the pool (Settings > Claude
// Accounts, Settings > Account pool); both read the store through the readers.
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";

const api = _api as any;

export type PoolSplit = { user_id: string; name: string; tokens: number };
export type PoolAccount = {
  _id: string;
  share_key: string;
  /** null: the owner's personal row, their own machines alone. */
  team_id: string | null;
  /** Personal row: the machines it is narrowed to, or null for all of yours. */
  device_ids?: string[] | null;
  user_id: string;
  contributor_name: string;
  mine: boolean;
  email: string;
  holder_device_id: string;
  /** No line host is moved onto it. Absent on the stub a share press writes. */
  line_refused?: boolean;
  profile_name: string | null;
  tier: string | null;
  subscription: string | null;
  usage: any;
  machines: number;
  shared_at: number;
  split: PoolSplit[];
};

/** How often the inbox's banner asks for the pool. It reads which machines an account may run on, which moves when
 *  someone changes it; held live, every usage reading of every pooled account sent the pool again, 120 times a minute
 *  (2027-01-02). */
export const BANNER_POOL_EVERY_MS = 20_000;

/** Feeder: the complete pool of every team the viewer is on (snapshot). Live, for the pages that change it and show its
 *  meters; `every` reads it on a clock instead. */
export function useSyncAccountPool(every?: number) {
  return useSyncCollection("accountPool", api.accountPool.listPool, {}, { every });
}

/** The fields the pool surfaces draw; a re-sent meter or split wakes them, nothing else does. */
const poolSig = (r: PoolAccount) =>
  `${r.team_id}|${r.email}|${r.machines}|${r.device_ids ? r.device_ids.join(",") : "*"}|${r.usage?.fetched_at ?? 0}|${r.split.map((s) => `${s.user_id}:${s.tokens}`).join(",")}|${r.profile_name ?? ""}|${r.line_refused ? 1 : 0}`;

/** Reader: the pool rows, optionally narrowed to one team. */
export function useAccountPool(teamId?: string | null): PoolAccount[] {
  return useCollectionRows<PoolAccount>("accountPool", {
    where: teamId ? (r) => String(r.team_id) === teamId : undefined,
    sig: poolSig,
  });
}
