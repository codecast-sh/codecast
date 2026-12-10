# Adopting a sharded collection in codecast (after ct-93938 passes)

The engine change alone touches nothing in codecast: no key is large until its registry entry says so. Adopting `liveElements` means:

1. Vendor the branch: apply it to `~/src/platform` on MacBook-Pro-182, then `scripts/vendor-platform.sh` in codecast (which reinstalls and refreshes `platform/vendor-manifest.txt`).
2. Migrate every reader and writer of `liveElements` to the accessors from `@platform/engine`. Today these are `components/live/useLiveArtifact.ts`, `hooks/useSyncLiveArtifact.ts`, `store/liveArtifactsSlice.ts`, `store/undo/writers.ts`, `store/idbCache.ts`:
   - `coll[id]` → `rowOf(coll, id)`; `coll[id] = row` → `setRow(coll, id, row)`; `delete coll[id]` → `deleteRow(coll, id)`. An unmigrated `delete` is a silent no-op on a container, so grep for it.
   - `Object.keys/values/entries(coll)`, `for..in` → `rowIds` / `rowsOf` / `forEachRow`.
   - Per-doc grouping (`rowsByDoc`) → `makeLeafMemo` per bucket, then merge, so a write rebuilds only the buckets it touched.
   - The `"liveElements:"` prefix scan over `pending` in `liveArtifactsSlice.ts` → `forEachLock(state, "liveElements", …)` / `setLock`.
3. Codecast's own `store/idbCache.ts` `writePatchesToIDB` runs `diffCollection` on the whole map. For a large key use `diffRows(shadowContainer, state[key], …)` with the last-written container as the shadow, as the engine's `createIdbCache` does. Persist `state.shardPending` per bucket (meta rows `shardPending:<store>:<shard>:<bucket>`), and call `adoptShardPending` on every load, even when no key is large (that is what moves locks back after a flip back to flat). A load that skips this drops every lock of the key.
4. Wire replication to the engine protocol (done in ct-93939's worktree, ~/src/worktrees/codecast-shadow). In `store/syncReplication.ts`:
   - the host's write binding forwards its third argument to `host.tee(patches, state, meta)`, and the host takes `onPeerWrite: (u) => store._notePeerWrite(u, true)`;
   - the follower takes `getState`, `isMutRowKey`, `onPeerWrite: (u) => store._notePeerWrite(u, false)` and `onOwnEcho` (`store._noteOwnEcho(u)` plus codecast's own `forgetSeenBeforeOwnEcho`, which serves its sync-log locks);
   - a synced follower's action tee is `follower.mutTee`, and `offerRollbackToHost` sends a refusal through the same tee.
   Pass `shape: shardShapeSignature(maps.largeKeys)` to both runtimes and classify `shardPending` as `local` when a key goes large.
5. Codecast's own mirrored-lock applier is gone (`inboxStore.applyReplicatedFields`, `MutUpdate`, `buildMutUpdates`, `followerActionTee`). The host applies a follower's edited fields through the engine (F17). Codecast's three rules on top of that live in `store/replicatedFieldPolicy.ts` as the engine's `acceptReplicatedField`: drop a write its sync-log acknowledgement already retired, a value the row already holds unlocked, and a clear of `inbox_killed_at` older than the stamp the row holds. Codecast keeps `protectReplicatedWrite` (gesture-bridge locks under a follower's whole rows), its applier for whole rows, removals and `readds`, and the gesture bridge's `ack` broadcast. It sets `landLocksOnAck: false`, because its locks retire through sync-log positions, delivery receipts and daemon echoes, and its acknowledgements carry no row versions. Taking F9 instead (row versions from dispatch, hold-until-echo for daemon fields) is ct-94061.
6. Bump nothing: the on-disk rows are unchanged. Flip `large: true` on the `liveElements` entry last, once the readers above are migrated; the accessors work on both shapes, so steps 2–5 ship first and leave every collection flat (steps 4 and 5 change replication behaviour, not the shape).

Shadow mode: steps 2–5 can land flat; the flip is then one line, revertible by flipping back (locks move back to the flat map on the next load).

## Open risks a reader must plan for

- **Key order is gone.** A large key iterates in shard order (by a hash of the id), not insertion order, and the order of `rowsOf` / `rowIds` / `forEachRow` / `Object.keys` changes whenever rows are added. A reader must not take the first row as the newest or oldest, must not rely on a list keeping its order across a write, and must not pair two collections by position. Sort explicitly by a field (`created_at`, a sheet's row/column, a board's z-order), and treat any order the UI shows as a sort the reader made.
- **Native persistence is O(collection) per flush.** The KV cache (expo-sqlite / AsyncStorage) keeps its one-JSON-blob-per-collection format, so every flush of a large key (debounced 400 ms) flattens and serializes the whole collection. Do not persist a large key on the phone until the KV cache stores rows individually; keep it unpersisted there, or memory-only.
- **App writes between recipes in one draft.** A `sync()` body that writes `pending` or a table itself between two engine sync recipes is not seen by the second recipe (the same as before this branch).

## Codecast's web cache vs the engine's `createIdbCache`

Codecast web does not use `createIdbCache`. Its production cache is its own `packages/web/store/idbCache.ts` (881 lines) plus `idbCollectionDiff.ts` (the delete rule), `cacheRetention.ts`, `pendingMessageJournal.ts` and `cacheOwnershipRule.ts`; mobile has a third copy, `idbCache.native.ts` (870 lines, kv-store with write-behind and split rows), which does not use the engine's `kvCache` either. The tester's harness runs the engine's cache, so none of the behaviour below is covered today. Consolidating means moving each row of this table into the engine (as config or a hook) and deleting web's copy.

| Behaviour | Web (`store/idbCache.ts`) | Engine (`createIdbCache`) | What consolidation needs |
|---|---|---|---|
| Database | `codecast-store`, version 95, schema signature pinned by a test | `config.dbName` / `config.dbVersion` | none; codecast passes its name and version |
| Secondary indexes | per collection from the registry (`liveElements: "_id, doc_id"` and about 50 others) | `_id` only | `indexes` per registry entry in the derived schema; the signature must not change |
| Outbox table | `dispatchOutbox: "id"`, no index on purpose: Chromium keeps a deleted row's index entry while a connection is open, and an indexed read of the empty table took 476 ms in a day-old tab; `loadOutbox` sorts in memory | `"id, ts"`, `orderBy("ts")` | engine bug: drop the `ts` index (a schema version bump for engine apps) |
| Outbox args | `storableActionArgs` strips what cannot be cloned; skipped when the cache is not owned or in docs shots | stores the entry as given | an `outboxArgs` hook and the ownership gate below |
| Which store deletes reach disk | exclude lock, a client-minted stub id (not a Convex id), or a snapshot prune recorded by `noteSnapshotSync` (`deleteAllowed`, `durableDeletes`, `hasSnapshotDrops` forces a full diff) | exclude lock only; a stub row stays on disk forever and comes back next to its server twin at load (the duplicated-message bug web fixed) | `deleteAllowed(key, id, pending)` hook, the snapshot ledger moved into the engine's sync path (`syncTable` with a non-delta sync knows the dropped ids), `cacheFloorUnderSnapshot` at hydration |
| Pending blob | written at once (decision A, both copies) | same | none |
| Other meta | coalesced 250 ms, flushed on pagehide / hidden | same | none |
| Load: partial keys | `loadCache(keys, context)` loads a subset (paint phase first, rest later); `loadCacheSync` / `loadPaintCacheSync` exist for native | loads everything | `keys` and `context` arguments; the sync variants stay native-only |
| Load: retention | sessions by `partitionSessionRetention(liveInboxIdList, lastFocusedConversationId)`, `COLLECTION_RETENTION` per key (docDetails, mySends), the `conversations` meta blob pruned with the sessions rule; dropped rows deleted from disk | tombstone expiry only (the engine has `partitionCacheRetention` but `createIdbCache` never calls it) | a `retention` entry per registry key, given the loaded meta |
| Load: row hydrators | `collectionRowHydrator(key)` trims rows on the way in and writes the trimmed rows back | validator only | a `hydrateRow` registry hook |
| Account ownership | every read resolves the stored JWT's principal against `meta.currentUser`; a foreign or unreadable owner purges the cache (keeping the principal's own pending input); every write is dropped unless the principal matches the bound owner | none: a second account on the same browser reads the first account's rows | an `owner` hook (`principal()`, `tokenState()`) gating reads and writes, and purge-on-foreign |
| Pending input journal | typed-but-unsent messages go to localStorage synchronously, then into meta rows `pendingInput:v1:<owner>:<id>`; migrates the legacy `pendingMessages` / `queuedMessages` blobs | none | stays app code but must run inside the engine's meta table; needs a `meta` handle (`get`, `put`, `where startsWith`) on the cache |
| Conversation message cache | two tables, `conversationMessages` (`convId, latestTimestamp`, row = `{convId, messages, pagination, latestTimestamp}`, tail-trimmed by `persistedMessageTail`) and `conversationUserMessages`, pruned together; one write in flight per conversation | detail tables, row = `{key, value, latestTimestamp}`, each pruned on its own | detail tables with a row codec (keep web's on-disk shape) and linked pruning, or migrate the rows once with a version bump |
| Detail prune limits | 1000 conversations, 30 days | 300 rows, 30 days (per table config) | config |
| Upgrade blocked | `setUpgradeBlockedListener` reports a version change blocked by another tab | none | `onUpgradeBlocked` config |
| Missing tables | a registry key with no table fails loudly (`MISSING_COLLECTION_TABLES`) | derived, so impossible | none |
| Retired v2 storage | `salvageLocalFirstV2Data` copies parked writes out of `codecast-store-v2:*` and deletes those databases | none | stays app code (one-off migration) |
| Purge | `purgeLocalCache({ keepPendingInputFor })` stops the journal, drops buffers, deletes and reopens the database, restores the kept input | deletes the database, does not reopen it | reopen after delete, and a `keep` predicate over meta rows |
| Follower windows | a follower persists only its `local` keys marked `perWindow` (`followerPersistence.ts`); the host writes the rest | the runtime's follower tee persists nothing | a `perWindow` flag on registry entries honoured by the follower's write binding |

**Where each row went (ct-94061, engine c643d9c and later; codecast in ~/src/worktrees/codecast-shadow).** Codecast's `store/idbCache.ts` now builds on `createIdbCache`. Rows, locks, meta blobs and the outbox persist through the engine, configured by `PlatformConfig.cache`:
- secondary indexes: `RegistryEntry.indexes` (the schema signature is unchanged);
- the delete rule: `cache.deleteAllowed`, `needsFullDiff`, `fullDiffWritten` (codecast's snapshot ledger);
- keyed loads with context, load-time retention and the conversations blob prune: `loadCache(keys, context)`, `cache.retain`, `cache.afterLoad`;
- row hydrators: `RegistryEntry.hydrateRow`;
- the account gate on writes: `cache.canWrite`;
- outbox args: `cache.storableOutbox`;
- purge keeping the account's own input: `purgeLocalCache({ keepMeta })`, which now reopens the database;
- the upgrade-blocked callback: `cache.onUpgradeBlocked`.
Codecast's tombstone window rides `excludeTombstoneTtlMs`.

What stays codecast code, on the engine's database: the pending-message journal, resolving which account owns the cache (and the pending-input-only load for a cache it does not own), the conversation message tables and their linked pruning, and the v2 salvage. Mobile's copy is ct-94062.

Web-only behaviours the harness must cover once they move: the delete rule (stub ids and snapshot prunes), load-time retention and hydrators, account ownership and purge, the pending input journal, the conversation message tables and their linked pruning, the unindexed outbox.
