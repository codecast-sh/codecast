// Reading and releasing pending locks wherever they live. A flat collection
// keeps its locks in `state.pending`; one registered `large` keeps them in
// `state.shardPending`, in the bucket of the row (@platform/engine shards.ts).
// Code that takes any collection goes through these. Planting needs no helper:
// the engine moves a lock written into `pending` to the home of its collection
// when the action commits.
import { current, isDraft } from "mutative";
import { SHARD_PENDING_KEY, forEachLock, lockOf, lockRowId, setLock, type PendingEntry } from "@platform/engine";

/** The lock held under `key`: `store:id:field` for a "field" lock, `store:id`
 *  for a row's "include" or "exclude" (either names the row's one lock). */
export function lockAt(state: any, key: string, type: PendingEntry["type"] = "field"): PendingEntry | undefined {
  const { store, id } = lockRowId(key, { type });
  return lockOf(state, store, id, key);
}

/** Drop the lock under `key` (see lockAt) from whichever home holds it. */
export function dropLock(draft: any, key: string, type: PendingEntry["type"] = "field"): void {
  const { store, id } = lockRowId(key, { type });
  setLock(draft, store, id, key, undefined);
}

/** Every lock of every collection, as a list, so a caller may drop locks while it walks. */
export function lockEntries(state: any): Array<[string, PendingEntry]> {
  const out = Object.entries((state.pending ?? {}) as Record<string, PendingEntry>);
  const homes = state[SHARD_PENDING_KEY];
  if (!homes) return out;
  // Read plain: a walk through the draft would make a proxy of every bucket.
  // Without `pending` in it, so a flat lock is not listed twice.
  const sharded = { [SHARD_PENDING_KEY]: isDraft(homes) ? current(homes) : homes };
  for (const store of Object.keys(sharded[SHARD_PENDING_KEY])) {
    forEachLock(sharded, store, (key, entry) => out.push([key, entry]));
  }
  return out;
}
