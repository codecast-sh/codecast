// @platform/engine — the local-first store engine.
//
// The engine owns the mechanics: optimistic writes with pending protection, a
// durable dispatch outbox that survives reloads, identity-preserving sync, IDB
// persistence with boot hydration, and the render-cost tools (wake signatures,
// coarse clocks) that keep a live app off the main thread. It knows nothing
// about any application's entities — everything domain-shaped arrives through
// PlatformConfig.

export { createLocalFirstStore, type LocalFirstStore } from "./store";
export { createPersistence, unionHydrate, hydrateMergeValue, unionSharded, mergeShardPending } from "./persistence";
export type { Persistence, PersistenceHooks, StoreLike } from "./persistence";

export {
  action,
  afterCommit,
  sync,
  asyncAction,
  receiptAsyncAction,
  mutativeMiddleware,
  actionKind,
  flagsOf,
  groupPatchesByTable,
  generateAutoPending,
  collectActionFieldLocks,
  releaseActionFieldLocks,
  outboxCoalesceKeyFor,
  isPermanentDispatchError,
  isParkedDispatchError,
  makeIsMustDeliverEntry,
  makeOutboxFailureDisposition,
  defaultIsServerId,
  CommandReceiptRejectedError,
  OutboxGaveUpError,
  DispatchNotWiredError,
  StaleDispatchBindingError,
  UnsupportedOutboxOperationSchemaError,
  MAX_OUTBOX_BOOT_ATTEMPTS,
  OUTBOX_MAX_REPLAY_AGE_MS,
  STORAGE_WATCHDOG_MS,
  STORAGE_WATCHDOG_MAX_TIMER_LAG_MS,
  STORAGE_WATCHDOG_RECHECK_MS,
  CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION,
  engineStats,
  type MiddlewareOptions,

  type GroupPatchesContext,
  type ActionFlags,
  type ActionCommit,
} from "./middleware";

export { applySyncTable, applySyncRecord, applySyncPatch, applyShapeLocks, sameShape, SEEN_ABSENT, seenValue, pendingForStructuredClone } from "./syncProtocol";
export { freezeTable, revokedDraftPaths } from "./freeze";
export { createSyncEngine, applyMerge, rekeyPending, type SyncEngine } from "./syncEngine";

export { deriveRegistryMaps, type RegistryMaps } from "./registry";

export {
  SHARD_COUNT,
  BUCKET_COUNT,
  SHARD_PENDING_KEY,
  shardPos,
  isSharded,
  emptySharded,
  shardify,
  normalizeSharded,
  rowOf,
  hasRow,
  rowsOf,
  rowIds,
  rowCount,
  forEachRow,
  flatRows,
  leavesOf,
  makeLeafMemo,
  setRow,
  deleteRow,
  withRow,
  shardedEditor,
  diffRows,
  toLogicalPatches,
  lockRowId,
  lockOf,
  forEachLock,
  setLock,
  diffShardLocks,
  shardShapeSignature,
  type Sharded,
  type Leaf,
  type Coll,
} from "./shards";
export { applySyncTableSharded, isEmptySharded } from "./shardedSync";

export {
  createIdbCache,
  expireExcludeTombstones,
  adoptShardPending,
  PERSISTENCE_AVAILABLE,
  DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS,
  type IdbCache,
  type PlatformCache,
  type DetailRecord,
} from "./idbCache";
export { createKVCache, type KVStore } from "./kvCache";
// From the cache contract itself: a platform-resolved ./idbCache (the native
// one) does not re-export it.
export { overlayHeldLocks } from "./cacheContract";
export { diffCollection, diffPatchedRows, patchedIds, createCoalescedWriter, type CollectionDiff } from "./idbCollectionDiff";
export { partitionCacheRetention, type CacheRetentionPolicy } from "./cacheRetention";

export { stableRefId, rowSigExcluding, makeCollectionSig } from "./wakeSig";

export {
  pushUndo,
  performUndo,
  performRedo,
  undoEntry,
  undoTo,
  redoTo,
  undoGroup,
  withoutUndo,
  showUndoToast,
  canUndo,
  canRedo,
  deferUndoGesture,
  commitPendingUndoGestures,
  getUndoHistory,
  subscribeUndoHistory,
  setUndoNotifier,
  configureUndoStack,
  getUndoKeyboardWindowMs,
  undoRowCount,
  undoKeyboardSince,
  markUndoOutboxRefused,
  rekeyUndoIds,
  suspendUndoRecording,
  _resetUndoStacks,
  __undoStackWindowSlots,
  onUndoReset,
  resetUndoHistory,
  DEFAULT_UNDO_KEYBOARD_WINDOW_MS,
  DEFAULT_UNDO_STACK_LIMIT,
  DEFAULT_UNDO_HISTORY_LIMIT,
  UNDO_COALESCE_WINDOW_MS,
  type UndoNotifier,
  type UndoHistoryItem,
  type UndoHistorySnapshot,
} from "./undoStack";
export {
  enumerateTouchedCells,
  captureCells,
  plantedEntries,
  guardUndo,
  writeBeforeValues,
  planReplayPasses,
  readCell,
  type TouchedCell,
  type TouchedCellShape,
  type CellShapeKind,
  type CaptureShape,
  type ReplayPass,
} from "./undo";

export { makeUseTrackedStore, useCoarseNow, useSyncRefresh, useUndoHistory, type TrackedStoreSource } from "./react";

export {
  createClientSync,
  SyncOrderError,
  type ClientSync,
  type ClientSyncOptions,
  type DeltaPage,
  type DeltaSubscription,
  type SyncPhase,
  type SyncSession,
  type SyncTransport,
} from "./binding";

export type {
  PlatformConfig,
  PlatformStoreInternals,
  RegistryEntry,
  SyncOpts,
  PendingEntry,
  OutboxEntry,
  ActionFieldLock,
  ActionTeeMeta,
  MergeSpec,
  MergeSpecMap,
  MergePolicy,
  MergeFn,
  ReceiptContinuations,
  ViewGuard,
  ViewGuardChange,
  Invocation,
  CellChange,
  UndoCtx,
  UndoSpec,
  UndoWriter,
  UndoConfig,
  UndoEntry,
  UndoOutcome,
  DetailTableConfig,
  PersistenceKind,
  DispatchTableKind,
  HydrationPhase,
  HydrationMerge,
  DispatchFn,
  IDBWriteFn,
  OutboxEnqueueFn,
  OutboxEnqueueOptions,
  OutboxRemoveFn,
  OutboxLoadFn,
  MaybePromise,
} from "./types";

export { rowsToCamel, patchesToSnake } from "./case";
export {
  extractReplicationUpdates,
  snapshotEntries,
  createFollowerInbox,
  type ReplicationUpdate,
  type ReplicationMessage,
  type FollowerInbox,
  type FollowerInboxResult,
} from "./replication";
export {
  createReplicationHost,
  createReplicationFollower,
  type ReplicationChannel,
  type ReplicationHost,
  type ReplicationFollower,
  type ApplyUpdatesFn,
} from "./replicationRuntime";

export { defaultStampClock, keptOutboxStamp, mintOutboxStamp, OUTBOX_STAMP_KEY, OUTBOX_STAMP_STORE, STAMP_CLOCK_MAX_LEAD_MS, stampOutboxRow, stampOutboxRows, type OutboxStampAccess, type OutboxStampItem, type StampClock } from "./stampClock";
export { putStampedOutboxRows, tickBatched, type OutboxPut } from "./outboxBatchPut";
