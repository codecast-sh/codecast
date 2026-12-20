// A priority's pushes to main and the deploys that carried them, for its
// page's History: priorityShips.forPriority fed into the `priorityShips`
// collection, keyed by the priority's _id, read back from the store. Only a
// priority's page mounts it (never a pill or the list), and it pins its row
// against the cap (lib/detailRows). Both apps mount it (the phone's bundle
// reaches this file, so relative imports only).
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { PriorityShip, PriorityShips } from "@codecast/shared/contracts/priorities";
import { cachedAt, pinDetailRows } from "../lib/detailRows";
import { lookup } from "../lib/liveEntities";
import { useInboxStore } from "../store/inboxStore";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

export type PriorityShipsRow = PriorityShips & { _cachedAt?: number };

const FEED = {
  select: (row: PriorityShips | null) =>
    row ? [{ ...row, _cachedAt: cachedAt(useInboxStore.getState().priorityShips?.[row._id] as PriorityShipsRow | undefined, Date.now()) }] : [],
};

const NONE: PriorityShip[] = [];

/** Feeder and reader: a priority's pushes by `pri-N`, newest first, and whether older ones were left out. */
export function usePriorityShips(shortId: string | null | undefined): { ships: PriorityShip[]; cut: boolean } {
  const ref = shortId ? shortId.toLowerCase() : null;
  useSyncCollection("priorityShips", api.priorityShips.forPriority, ref ? { short_id: ref } : "skip", FEED);
  const row = useInboxStore((s) => (ref ? (lookup((s as any).priorityShips, ref) as PriorityShipsRow | undefined) : undefined));
  const id = row?._id;
  useWatchEffect(() => (id ? pinDetailRows("priorityShips", [id]) : undefined), [id]);
  return { ships: row?.ships ?? NONE, cut: !!row?.cut };
}
