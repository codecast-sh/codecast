// The sync log's bootstrap floors, as the store records them (ct-112518).
import { sync } from "./mutativeMiddleware";

export type SyncFloorsSliceState = {
  // Bumped when the floors' contract is voided for the page session — a
  // retention resync restamped a cursor at a later head, a team scope was
  // (re)added — so every mounted one-shot floor recuts. Monotonic across a
  // sign-out (clearProtectedInboxMemory), so a floor cut for the previous
  // principal can never apply into the next one's store. Ephemeral.
  syncLogFloorEpoch: number;
  bumpSyncLogFloorEpoch: () => void;
  // The bootstrap floors (bootstrapKey: collection + args) whose rows have
  // landed in this store under the current floor epoch. Replicated, so a
  // follower promoted to sync host knows which floors its replica already
  // holds and does not fetch and apply them again at takeover (ct-112518).
  // Cleared with every epoch bump; never persisted: a reload recuts. Ephemeral.
  syncLogFloorsLanded: Record<string, true>;
  noteSyncLogFloorLanded: (floorKey: string) => void;
  setSyncLogFloorsLanded: (landed: Record<string, true>) => void;
};

type Floors = Pick<SyncFloorsSliceState, "syncLogFloorEpoch" | "syncLogFloorsLanded">;

export function createSyncFloorsSlice(): SyncFloorsSliceState {
  return {
    syncLogFloorEpoch: 0,
    bumpSyncLogFloorEpoch: sync(function (this: Floors) {
      this.syncLogFloorEpoch += 1;
      this.syncLogFloorsLanded = {};
    }),
    syncLogFloorsLanded: {},
    noteSyncLogFloorLanded: sync(function (this: Floors, floorKey: string) {
      if (!this.syncLogFloorsLanded[floorKey]) this.syncLogFloorsLanded[floorKey] = true;
    }),
    setSyncLogFloorsLanded: sync(function (this: Floors, landed: Record<string, true>) {
      this.syncLogFloorsLanded = { ...landed };
    }),
  };
}
