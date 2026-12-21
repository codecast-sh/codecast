// Public types for the local-first engine.
//
// Everything the engine needs to know about an application's data model arrives
// through PlatformConfig. The engine itself knows only two vocabulary words:
// a "collection" (an id-keyed map of rows, each row carrying `_id`) and a
// "singleton" (one object under a store key).

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export type PersistenceKind = "collection" | "meta";
export type DispatchTableKind = "collection" | "singleton";
export type HydrationPhase = "critical" | "deferred";
export type HydrationMerge = "shape" | "fill";

export type RegistryEntry = {
  persistence?: {
    kind: PersistenceKind;
    key: string;
  };
  // Boot hydration is automatic for every persisted key — registering a
  // persistence entry IS the permission to load AND save. This field only
  // tunes it, never gates it:
  //   phase "critical" (default) — applied in the first hydrate pass, before
  //     first paint; "deferred" — applied a tick later (heavy list-view data).
  //   merge "shape" (default) — objects union (cache as floor, live wins
  //     per key), arrays fill only an empty slot, scalars replace; "fill" —
  //     only lands while the store slot is still null (live-synced singletons
  //     a stale cache must never clobber).
  //   "manual" — the hydration caller consumes the cached value with bespoke
  //     logic (excluded from the derived apply lists).
  hydration?: { phase?: HydrationPhase; merge?: HydrationMerge } | "manual";
  localFirst?: boolean;
  // How the key syncs, where the registry says: a local-first list or
  // singleton protects its rows and fields by diffing the slice (see
  // generateAutoPending), and `rowKey` names a list row's identity field.
  sync?: { kind?: "collection" | "singleton" | "list" | "scalar"; rowKey?: string };
  dispatchTable?: {
    table: string;
    kind: DispatchTableKind;
    // When set, ONLY these fields dispatch — for a store key that is a
    // client-side projection of another table, where most fields are
    // server-derived enrichment that must never be patched back, but a few
    // user-gesture fields are real server state.
    fields?: readonly string[];
  };
  dispatchFieldTable?: string;
  // Per-row validity for a persisted collection. Rows failing this are dropped
  // (and removed from disk) at cache hydration. Guards against foreign
  // documents persisted under the wrong collection, which would otherwise
  // linger in the never-pruned cache forever as phantoms.
  validRow?: (row: any) => boolean;
  // A persisted collection's Dexie schema ("_id, doc_id"): secondary indexes
  // let a slice be read off disk without a scan. Default "_id".
  indexes?: string;
  // Trims a persisted row on the way in at hydration; a row it changes is
  // written back so disk shrinks with memory. Sees the loaded lock map.
  hydrateRow?: (row: any, ctx: { pending: Record<string, any> }) => any;
  // Fields on a localFirst collection that auto pending protection must skip.
  // For an append-stream field (a row's comment list) the optimistic local
  // value contains stub content the server echo can never match, so a field
  // lock would freeze the field forever; instead the optimistic write renders
  // until the server's authoritative set reconciles it. Stale locks on these
  // fields are also dropped at cache hydration.
  unprotectedFields?: readonly string[];
  // Hold the collection sharded (shards.ts): a write copies only the buckets
  // it touches. Readers and writers go through the shards.ts accessors.
  // Collections only; not with an altKey sync.
  large?: boolean;
};

// ---------------------------------------------------------------------------
// Pending protection + outbox
// ---------------------------------------------------------------------------

export type PendingEntry = {
  type: "exclude" | "include" | "field";
  value?: any;
  ts?: number;
  // This lock's own identity (newLockId), set when an action plants it.
  // Writes in one millisecond can repeat a value on one cell (an undo walk
  // replays its steps in one loop), so (ts, value) cannot tell their locks
  // apart; a refusal or an undo finds its own lock by this (sameLock).
  lock?: string;
  // Exact hidden timestamp expected from a hide/unhide reconcile. This is
  // intentionally distinct from `ts`, which is only the local lock freshness
  // clock and may be sampled a millisecond later by the middleware.
  hideAck?: number;
  // A field lock's record of the server values it hid, oldest first and
  // bounded (lockSaw). A refused write's rollback reads it: a displaced lock
  // whose own value is here was already echoed and is not brought back, and
  // the newest value is what the server holds (releaseActionFieldLocks).
  seen?: unknown[];
  // An exclude planted by a scope revocation purge carries the scope key it
  // was purged for, so a rejoin can lift exactly those (the rows are gone, so
  // nothing else can name them).
  scope?: string;
  // An exclude a scoped prune planted (pruneAbsentScope): the server's word at
  // one moment that the row was gone. A later complete answer for the same
  // scope that carries the row is its newer word, and lifts it.
  pruned?: true;
  // The write that planted this lock reached the server (its send was
  // acknowledged, or after a reload no outbox row carries it any more). The
  // server holds that value or a newer one, so the lock stops protecting: the
  // next push that carries the row is the server's word on it, an echo or
  // not, and a complete answer that lacks a created row means it is gone.
  landed?: true;
  // The row version (updated_at / updatedAt) the landed write produced, when
  // the acknowledgement said (PlatformConfig.ackVersion). The lock then yields
  // only to a push at or after it, so no stale push can bring back the value
  // the write replaced, whatever order the transport delivers in.
  landedAt?: number | string;
  // Planted while an older send of the same cell was unsettled. The server
  // may still hold the value from before that send, and it can equal this
  // lock's value, so an equal push is no echo of this write yet. Cleared
  // once no older send of the cell is unsettled; a landed lock yields anyway.
  behind?: true;
  // A host's mirror of a follower window's unconfirmed write (F17): it holds
  // the follower's value here until that write is echoed, acknowledged or
  // refused. It protects the value, never the row: it goes with its row.
  mirror?: true;
  // A mirror's follower: the outbox owner of the window whose write it holds. When that window is gone and no
  // outbox row on disk carries the write, nothing can send it any more, and the mirror goes (departed owner).
  origin?: string;
  // An acknowledgement the app recorded on the lock (codecast: the sync-log
  // positions its write was acknowledged at). The app retires such a lock
  // itself, when its cursor passes that position; the engine never settles it
  // on a guess, on any page, after any reload (F34).
  ack?: unknown;
  // A field lock's rollback base: the server's value for the cell when the
  // lock was planted (SEEN_ABSENT for an absent field). A lock that replaces
  // another inherits that lock's base, never its value, unless the server
  // took that value (landed, acknowledged) or showed a newer one (seen), so
  // a refusal never restores a value only a superseded write held (F42).
  base?: unknown;
  // The cell showed an unconfirmed value whose server base nobody knew (a
  // relay from an older host): a refusal restores the shown value with the
  // row's version dropped, so the next push of the row replaces it (F45).
  baseStale?: true;
};

export type OutboxEntry = {
  id: string;
  action: string;
  args: any;
  patches: any;
  result: any;
  ts: number;
  // Failed boot replays so far; entries are given up on at
  // MAX_OUTBOX_BOOT_ATTEMPTS unless they are must-deliver.
  attempts?: number;
  // The window that enqueued the row (outboxOwner.ts). While that window is
  // alive, only it delivers the row; absent on rows from older builds.
  owner?: string;
  operationSchemaVersion?: number;
  // Present on repeated-write actions (see outboxCoalesceKeys): the outbox
  // keeps at most one row per key, newest wins.
  coalesceKey?: string;
  // The field locks the action planted, with what each replaced, so a
  // permanent refusal can lift them and put the prior values back
  // (releaseActionFieldLocks). Absent when the action protected no field.
  locks?: ActionFieldLock[];
  // Outbox ids this row must not overtake (an undo after the write it
  // reverses). A drain holds the row while one of them is still undelivered.
  after?: string[];
  /** The rows in `after` this row writes back whole (an undo's reversal, or a newer write of every cell an in-flight
   *  send wrote): it overtakes them, so a page that adopts the outbox drops them rather than replaying their older
   *  values over this row's (soak 104189: an adopter re-sent an overtaken s.n=1 over the newer s.n=2). */
  overtakes?: string[];
  /** The server acknowledged this send; the row only waits to be removed.
   *  Recorded on disk before the removal, so no page sends it again (F36). */
  acked?: true;
  /** When this row's send first left (a live send or a drain's re-send). A row with it went out at least once, so a newer
   *  write of its cells does not wait behind it; a row without it may never have been sent and still holds such a write. */
  sentAt?: number;
  /** Cells this row writes as a same-value (forced) edit: no lock covers them, so no ack refuses their replay; every page drops them behind a newer write of the cell (RC23, mid 473). */
  forced?: string[];
  /** The rows in `after` this row's forced cells follow: this page's own held or in-flight writes of the same row (a
   *  delete, a restore, an edit of the cell). A forced row sent ahead of them lands first and they put the row's older
   *  value back over it (RC42 soak 101043). Every other `after` a row shares only forced cells with holds nothing (300284,
   *  162); these do. */
  forcedAfter?: string[];
};

/** One field lock an action planted on a localFirst row, and what it replaced. */
/** What an action tee call carries beyond its patches: `refused` names the
 *  locks a refused dispatch rolled back, so a replica can release its mirror. */
export type ActionTeeMeta = {
  refused?: ActionFieldLock[];
  /** The write's outbox stamp. */
  ts?: number;
  /** The locks the write planted (their ids travel with a follower's mut). */
  locks?: ActionFieldLock[];
  /** Rows whose create needed a retry before it landed (announced to every window). */
  recreated?: Array<{ key: string; id: string; ts: number }>;
  /** Locks of this window's writes that were just acknowledged (a follower forwards them to its host). */
  acked?: Array<{ key: string; id: string; field: string; lock: string; at?: number | string }>;
  /** Locks of this window's writes it settled with no acknowledgement, a newer write having taken the cells (a follower forwards them so its host releases its mirrors). */
  settled?: Array<{ key: string; id: string; field: string; lock: string }>;
  /** Cells the write names with no lock (same-value edits, forced or no-op): no window mirrors them. */
  unlocked?: Array<{ storeKey: string; recordId: string; field: string }>;
};

/** A replicated write as the store sees it (replication.ts ReplicationUpdate). */
export type ReplicatedWrite = {
  key: string;
  upserts?: any[];
  removes?: string[];
  wrote?: Record<string, string[]>;
  fields?: Record<string, Record<string, unknown>>;
  locks?: Record<string, Record<string, string>>;
  release?: Record<string, Record<string, unknown>>;
  /** Per row, fields the write names with no lock (ReplicationUpdate.unlocked). */
  unlocked?: Record<string, string[]>;
  rollback?: true;
  ts?: number;
  /** Per row, the fields the sending host shows under an unlanded lock (ReplicationUpdate.held). */
  held?: Record<string, string[]>;
  heldOwn?: Record<string, string[]>;
  /** Per row, cells a host relayed held that the server has since confirmed (its lock acked, landed or gone): no row comes with them. */
  confirmed?: Record<string, string[]>;
  /** Rows the host has had no server push of since it booted (ReplicationUpdate.unconfirmed). */
  unconfirmed?: string[];
  heldBase?: Record<string, Record<string, unknown>>;
  /** The outbox owner of the follower whose write this is (a mut relayed to the host). */
  owner?: string;
};

export type ActionFieldLock = {
  key: string;
  storeKey: string;
  recordId: string;
  field: string;
  ts: number;
  value: unknown;
  prior: unknown;
  hadPrior: boolean;
  // The planted entry's id (PendingEntry.lock), absent on older outbox rows.
  lock?: string;
  /** The lock's server base and staleness as planted (PendingEntry.base, baseStale), for a page that adopts the row. */
  serverBase?: unknown;
  baseStale?: true;
  priorLock?: PendingEntry;
  // A list row the action added (include) or removed (exclude) rather than a
  // field it changed; `rowKey` names the row's identity field and `index`
  // where a removed row sat.
  membership?: "include" | "exclude";
  rowKey?: string;
  index?: number;
  /**
   * An exclude lock's row as the server last showed it to this page: `prior` with every cell an unconfirmed write
   * held set back to that write's server value (seen, else base). Absent when no cell was unconfirmed (`prior` is the
   * server's row then: serverView "prior"), and on rows written before RC36.
   */
  serverPrior?: Record<string, unknown>;
  /** "prior" when the captured row held no unconfirmed cell. */
  serverView?: "prior";
  /** Cells of serverPrior whose server value nobody knew (an unconfirmed write with no base). */
  unknownFields?: string[];
};

// ---------------------------------------------------------------------------
// Sync recipes
// ---------------------------------------------------------------------------

export type MergePolicy = "replace" | "local_wins" | "set_union" | "deep_merge";
export type MergeFn = (local: any, server: any, initialized: boolean) => any;
export interface MergeSpecMap { [key: string]: MergePolicy | MergeSpecMap | MergeFn }
export type MergeSpec = MergePolicy | MergeSpecMap | MergeFn;

export type SyncOpts = {
  kind?: "collection" | "singleton" | "list" | "scalar";
  // A local-first list's row identity, the field a lock names a row by
  // (default `_id`). Set it when optimistic rows carry a stub `_id` but share
  // a natural key with the server row (a bookmark's message_id).
  rowKey?: string;
  // Skip the updated_at version bail. Replicated OPTIMISTIC rows change fields
  // without bumping updated_at, so to the version heuristic they look like
  // heartbeat no-ops and are dropped. Field-level identity reuse still applies,
  // so a genuinely unchanged row remains a no-op.
  force?: boolean;
  merge?: Record<string, MergeSpec>;
  altKey?: string;
  keepSelected?: string;
  // Runs after the merge has landed. For a collection, `result` is the table
  // just committed: read it, never write into it or into draft[field] (a
  // collection may be frozen, and a copy made through the draft carries
  // drafts). To change rows, return a replacement table built from `result`;
  // syncTable commits it. A singleton or list transform edits `result` in place.
  transform?: (draft: any, result: any, incoming: any, initialized: boolean, prev?: any) => Record<string, any> | void;
  // A row the push carries lifts its own exclude tombstone (applySyncTable).
  incomingLiftsExcludes?: boolean;
  extra?: Record<string, any>;
  // When true, `incoming` is treated as a partial set of changed records:
  // missing rows in `prev` are preserved instead of being dropped. Used for
  // delta-cursor queries. Soft-deletes arrive as updated rows; hard deletes are
  // NOT supported in delta mode.
  isDelta?: boolean;
  // Perf escape hatch for applySyncTable's identity reuse: by default it compares
  // ALL scalar fields, so any per-push-churning scalar would re-render the row
  // every push. List such a field here to exclude it from the version key. Safe
  // to omit — a mistake here only costs an extra render, never a dropped update.
  ignoreFields?: string[];
  // Non-scalar fields the identity reuse must compare by CONTENT. The version
  // key skips objects and arrays (a live push re-sends every row as fresh
  // objects, so reference compare would churn every identity and content
  // compare of every nested value would cost a stringify per row per push).
  // That skip assumes a nested change always comes with a scalar change; a
  // server-joined field (a project's task counts, derived from other rows)
  // breaks the assumption and would be dropped. Name such fields here.
  deepFields?: string[];
  // Fields owned by a separate overlay channel, not the base payload. On a base
  // sync these keep their previous (overlay-set) value rather than being
  // clobbered by the base's null — so the base list and the overlay can write
  // the same rows without fighting.
  preserveFields?: string[];
  // Delta mode normally treats absence as "unchanged", so hard deletes never
  // propagate. When the payload is the COMPLETE server set for some scope, pass
  // a predicate for that scope: in-scope records absent from the payload are
  // removed via an exclude-pending entry (the deletion contract the IDB diff
  // honors). Per-call only — scope depends on what was fetched.
  pruneAbsentScope?: (record: any) => boolean;
  // Applied to `incoming` before the list/singleton equality bail. Use it to
  // quantize volatile fields (presence timestamps, streaming counters) whose
  // per-push value changes defeat the JSON compare even though nothing the UI
  // shows has changed.
  normalize?: (incoming: any) => any;
};

// ---------------------------------------------------------------------------
// Receipt continuations
// ---------------------------------------------------------------------------

/**
 * A create whose local result asks for follow-up work once the server
 * acknowledges the command (navigate somewhere, attach the new row to
 * something). `resolve` validates the intent carried by the optimistic local
 * result; `apply` performs it and returns whether it completed. Returning false
 * deliberately leaves the outbox row in place, so the next runtime observes the
 * finished world and retires the intent — that makes a crash between the effect
 * and the cleanup exactly idempotent.
 */
export type ReceiptContinuations = {
  resolve: (actionName: string, localResult: unknown) => unknown | null;
  apply: (ctx: {
    actionName: string;
    continuation: unknown;
    serverResult: unknown;
    commandId: string;
    getState: () => any;
  }) => boolean;
};

// ---------------------------------------------------------------------------
// View guard
// ---------------------------------------------------------------------------

export type ViewGuardChange = { field: string; from: any; to: any };

export type ViewGuard = {
  /** Store fields whose changes must be declared before they are applied. */
  fields: string[];
  /** Returns the fields to revert to their previous values. */
  audit: (changes: ViewGuardChange[], actionName: string) => string[];
};

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/** One action to run as part of an undo: its name, its args, and whether its draft runs. */
export type Invocation = { action: string; args: unknown[]; runDraft?: boolean }; // runDraft default true

/**
 * One store cell an action changed, with the values on either side. `field`
 * undefined is a whole row (a collection or list row added or removed) or a
 * scalar's whole value; `id` is "" for a singleton or a scalar.
 */
export type CellChange = {
  store: string;
  id: string;
  field?: string;
  before: unknown;
  after: unknown;
  hadBefore: boolean;
  hadAfter: boolean;
  kind: "protected" | "mirror" | "view";
  // How the cell is addressed in the store, and where a removed list row sat.
  shape?: "collection" | "list" | "singleton" | "scalar";
  index?: number;
};

export type UndoCtx = {
  action: string;
  args: unknown[];
  before: any; // whole states, read-only
  after: any;
  result: unknown;
  changes: readonly CellChange[];
};

export type UndoSpec = {
  /** null = do not record this call. */
  label: (ctx: UndoCtx) => string | null;
  /**
   * Overrides the store-derived server half. Derive the invocations from
   * `ctx.changes`: a partial undo asks again with the skipped rows taken out,
   * and refuses whole if an invocation still names one.
   */
  inverse?: (ctx: UndoCtx) => Invocation[] | null;
  ignoreFields?: readonly string[];
  /**
   * Store keys the config's `ignoreKeys` hides that this spec captures all
   * the same: a gesture whose whole change lives in one field of an ignored
   * key (codecast's inbox order, in the synced UI bag).
   */
  captureKeys?: readonly string[];
  /** Restore view fields if the view has not moved since. */
  restoreView?: boolean;
  /** Show the "<label> · Undo" toast on record. */
  toast?: boolean;
  coalesce?: boolean;
  /** A display-only history item (org); never on the stack. */
  external?: string;
  /**
   * Blind keyboard undo stops at it with a notice; only the toast and the
   * timeline may undo it. A function is asked once, when the entry is
   * recorded, so a spec can confirm only the direction that needs it.
   */
  confirm?: boolean | ((ctx: UndoCtx) => boolean);
  /**
   * How the inverse's server half stores what it restores, for a value the
   * server spells differently from the prior one (a verb that stamps a field
   * the row never had). Given the cells an undo writes, return them with
   * each such before value spelled the server's way; the replay then writes,
   * locks and compares that value, so the inverse's echo retires the lock.
   * `ctx` is the gesture as it was recorded, for a spelling that depends on
   * the row the gesture found. The writer route's counterpart is
   * `UndoWriter.clears`.
   */
  spell?: (cells: CellChange[], ctx?: UndoCtx) => CellChange[];
};

export type UndoWriter = {
  fields?: (id: string, fields: Record<string, unknown>, row: any, state: any) => Invocation[];
  restoreRow?: (id: string, row: any, state: any) => Invocation[];
  removeRow?: (id: string, row: any, state: any) => Invocation[];
  /**
   * How the server stores a field it cannot unset once set (a cleared task
   * assignee is stored as ""). An undo that takes such a field back to unset
   * restores this value instead, so the row is what the server will echo and
   * the replay's lock retires on that echo.
   */
  clears?: Readonly<Record<string, unknown>>;
};

export type UndoOutcome =
  | { ok: true; applied: number; skipped: number }
  // "already": every row is back at its before value, so there is nothing to
  // take back. A lone entry reports it as a conflict; a group child counts as
  // undone without a skipped row.
  | { ok: false; reason: "conflict" | "gone" | "expired" | "already" };

export type UndoEntry = {
  id: string;
  label: string;
  ts: number;
  status: "done" | "undone" | "conflict" | "refused" | "dropped" | "external";
  undo: () => UndoOutcome | void;
  redo: () => UndoOutcome | void;
  action?: string;
  args?: unknown[];
  changes?: CellChange[];
  planted?: Record<string, unknown>;
  children?: UndoEntry[];
  outboxIds?: string[];
  objects?: Array<{ store: string; id: string }>;
  skipped?: Array<{ store: string; id: string }>;
  external?: string;
  droppedBy?: string;
  undoneAt?: number;
  /** When a redo last put it back: the keyboard window counts from here too. */
  redoneAt?: number;
  mode: "generic" | "manual";
  /** From the spec: blind keyboard undo skips this entry with a notice. */
  confirm?: boolean;
  /** Outbox ids of this entry's own undo dispatches (a refused one puts the entry back). */
  replayOutboxIds?: string[];
  /** Which way those dispatches went: the stack the replay put the entry on. */
  replayDir?: "undo" | "redo";
  /**
   * The cells those dispatches wrote, as sent: `before` is the value written,
   * `after` the value it was written over. Never rebased: a refusal of the
   * replay reasons from what the replay carried, not from the entry's cells,
   * which other refusals may have moved since.
   */
  replaySent?: CellChange[];
  /**
   * The replay a later step of this entry overtook (a redo over its undo's
   * replay, an undo over a partial redo's), kept findable until that step
   * settles. When the step is refused and its rollback steps back past this
   * replay's dropped send, neither landed.
   */
  supersededReplay?: { ids: string[]; dir: "undo" | "redo" };
  /**
   * Rebases of this entry's cells by a refused forward write that arrived
   * while its undo replay was out, as cells (`before` the value moved from,
   * `after` the value moved to). The replay carried the old value: they apply
   * only if it is refused.
   */
  replayDeferred?: CellChange[];
  /**
   * The replayDeferred of replays a later step superseded, by the replay's
   * outbox ids. A later step recorded the value such a replay wrote as its
   * before (a re-invoke captures the screen), so if the replay is refused,
   * whenever that is and whatever steps came since, the moves apply to the
   * entry's cells.
   */
  lapsedDeferred?: Array<{ ids: string[]; moves: CellChange[] }>;
  /**
   * The forward ids a redo's re-invoke replaced (outboxIds holds the newest
   * forward's). The state the redo's undo replay wrote over is theirs, so a
   * refusal of one is judged when that redo settles (forwardRefused).
   */
  priorOutboxIds?: string[];
  /**
   * The forward this entry's current step builds on was refused while the
   * step was out (a redo replay re-sending the after values, or a re-invoke).
   * What stands is that step's alone: if it is refused too, or rolls back
   * past an undo replay it overtook, nothing of the entry stands.
   */
  forwardRefused?: boolean;
};

export type UndoConfig = {
  specs: Record<string, UndoSpec>;
  replayAction: string; // codecast: "applyUndoPatches"
  writers?: Record<string, UndoWriter>; // store keys off the patch rail
  stampFields?: ReadonlySet<string>; // "updated_at": restamped Date.now(), never compared
  // Fields the server assigns when it creates a row ("created_at"): the echo
  // of an add carries the server's own value, so the row-add guard skips them.
  serverAssignedFields?: ReadonlySet<string>;
  // A row the server keeps after a delete and the sync log still delivers,
  // marked (a doc with archived_at). The guard reads it as gone, so the undo
  // of the delete still applies once the marked row has synced back.
  tombstone?: (store: string, row: unknown) => boolean;
  ignoreKeys?: ReadonlySet<string>; // never captured (clientState, tabs, pagination, ...)
  beforeReplay?: (entry: UndoEntry, dir: "undo" | "redo") => void;
  // `how` says who wrote the values: "replay" when the engine wrote the
  // applied cells itself (an undo, a redo restoring fields), "reinvoke" when
  // a redo re-ran the original action, whose body announces its own effects.
  afterReplay?: (entry: UndoEntry, dir: "undo" | "redo", applied: readonly CellChange[], how: "replay" | "reinvoke") => void;
  restoreView?: (draft: any, field: string, value: unknown) => void;
  keyboardWindowMs?: number; // default 300_000
  stackLimit?: number; // default 100
  historyLimit?: number; // default 200
};

// ---------------------------------------------------------------------------
// Detail tables
// ---------------------------------------------------------------------------

export type DetailTableConfig = {
  /** Primary key field of the detail row (e.g. "threadId"). */
  keyField: string;
  /** Freshness stamp for cap/TTL pruning; defaults to write time. */
  latestTimestamp?: (value: any) => number;
  /** Most-recent rows to keep on disk. */
  maxRows?: number;
  /** Age past which a row is dropped. */
  ttlMs?: number;
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** An app's rules for the IndexedDB cache, beside the ones the registry derives. */
export type CacheHooks = {
  /** More tables beside the derived ones (name → Dexie schema), for the app's own stores. */
  extraTables?: Record<string, string>;
  /**
   * Whether a row gone from memory may leave disk. Default diskDeleteAllowed:
   * an exclude lock removed it, or its id is not a server id.
   */
  deleteAllowed?: (key: string, id: string, pending: Record<string, PendingEntry | undefined>) => boolean;
  /** Whether a collection's next write must diff every row (removals only a full diff finds). */
  needsFullDiff?: (key: string) => boolean;
  /** A collection's full diff was written (whatever needsFullDiff was waiting for is spent). */
  fullDiffWritten?: (key: string) => void;
  /** At load, which rows of a collection stay (the rest leave disk). `meta` is the loaded meta blobs plus the load's context. */
  retain?: (key: string, rows: any[], meta: Record<string, any>, now: number) => { keep: any[]; drop: string[] } | undefined;
  /** At load, after rows and meta are read: the app trims what it returns (a meta blob pruned by the rows' rule). */
  afterLoad?: (result: Record<string, any>, meta: Record<string, any>, now: number) => void;
  /** Whether a write may reach disk now (the cache belongs to the signed-in account). Default always. */
  canWrite?: () => boolean;
  /** A schema upgrade is blocked by another open tab (true), or went through (false). */
  onUpgradeBlocked?: (blocked: boolean) => void;
  /** The outbox entry as stored (strip what cannot be cloned), or null to keep it off disk. */
  storableOutbox?: (entry: OutboxEntry) => OutboxEntry | null;
};

export type PlatformConfig = {
  dbName: string;
  dbVersion: number;
  registry: Record<string, RegistryEntry>;
  syncRegistry: Record<string, SyncOpts>;
  // Fields where a server-omitted value and a local null mean the same
  // acknowledgement. All other fields keep strict null/undefined semantics.
  optionalClearFields?: ReadonlySet<string>;
  // Actions carrying user-authored content that MUST reach the server.
  mustDeliverActions?: ReadonlySet<string>;
  // Must-deliver intents that cannot be named by action alone (e.g. one
  // subcommand of a generic command action carries user-authored stakes).
  // OR'd with mustDeliverActions and the receipt-envelope rule.
  mustDeliverExtra?: (entry: OutboxEntry) => boolean;
  // Repeated writes that rewrite the same logical value each time. Only
  // register actions whose args carry the COMPLETE new value for the key.
  outboxCoalesceKeys?: Record<string, (args: any[]) => string | null>;
  // Rewrite a replayed patch payload (drop values that are stale by definition
  // once they survive a reload, e.g. a "where the user is right now" pointer).
  transformReplayPatches?: (patches: any) => any;
  viewGuard?: ViewGuard;
  receiptContinuations?: ReceiptContinuations;
  // Appended (in parentheses) to the storage watchdog's unhealthy log line, so
  // an app can point at its own most likely cause (e.g. another tab of the same
  // app holding the database open across a schema upgrade).
  storageWatchdogHint?: string;
  // Fields whose numeric write stamps the exact acknowledgement value onto the
  // sibling field-pending entries of the same row.
  hideAckFields?: ReadonlySet<string>;
  // Whether an id is a real server id. Stub ids never dispatch, and are the
  // rows an altKey supersede rekeys.
  isServerId?: (id: string) => boolean;
  /**
   * The row version a write produced, read from its send's acknowledgement
   * (the server-stamped updated_at, or a per-document revision compared the
   * same way). A landed lock then yields only to a push at or after it.
   * Default: `response.versions[table][id]`. Without a version the engine
   * relies on the transport delivering results after their acknowledgements
   * (Convex guarantees it): a landed lock yields to any push of its row that
   * is not older than the row shown.
   */
  ackVersion?: (response: unknown, table: string, id: string) => number | string | undefined;
  /**
   * Whether an acknowledgement lands the locks of the write it answers (F9;
   * default true). Set false when the app retires locks through its own
   * acknowledgement protocol (codecast: sync-log positions and delivery
   * receipts): no lock then lands, since the app would never retire it.
   * Acknowledgements land nothing; where the engine only guesses a write
   * settled (the reload sweep of locks no outbox row carries, a peer's newer
   * write overtaking an unanswered send) the lock is released instead, and
   * the server's next push shows what it holds. Otherwise each lock holds
   * until its echo or the app's own retirement.
   */
  landLocksOnAck?: boolean;
  /**
   * Dispatch actions whose server write is only their row patches (no side
   * effect from the call). A re-send of such a row that a trim emptied writes
   * nothing, so a drain sends no args-parity copy after it. Unset: every
   * action is taken to have a side effect (codecast's stash re-runs its
   * per-viewer hide from the call).
   */
  patchOnlyActions?: Iterable<string>;
  /** A user action's write of the value a server-confirmed row already shows, with nothing pending on the cell, is sent
   *  as a forced cell (RC30, rule (b), soak 104427): the user's later explicit write wins, as on main, over another
   *  device's change the page has not seen yet. false keeps it a no-op (the RC22 fallback). Replays never force. */
  forceSameValueWrites?: boolean;
  /** Actions whose whole effect is that a row exists again (an undo's restore of a deleted row): like
   *  dedupedCreateActions, a row of one never sent is retired once a server push shows its row (rule (iii), RC30).
   *  Every other never-sent row is sent, whatever another writer landed (400470). */
  restoreActions?: Iterable<string>;
  /**
   * Actions whose server mutation deletes the rows their args name. A live send of one waits for every older create
   * of such a row still on disk that this page does not know landed, whichever page made it: a delete of a row the
   * page knows only by id plants no lock and no patch, so nothing else tells the engine it deletes (RC35 m30soak
   * 300026). A delete of a row the page holds is also caught by its exclude lock. Unset: only that lock is read.
   */
  deleteActions?: Iterable<string>;
  /**
   * Create actions the server deduplicates (a client key or a command
   * receipt): a re-sent one is answered with the row it made and writes
   * nothing over a later edit, so a drain sends no args-parity copy after it.
   * Unset: a re-sent create may write its args again.
   */
  dedupedCreateActions?: Iterable<string>;
  /**
   * Host: whether a follower's edited field lands here, after the engine's own
   * ordering checks passed. Return false to drop it (no value, no mirror): for
   * rules only the app knows, such as a write its own acknowledgement path
   * already retired, or a field whose value orders itself (a server stamp).
   */
  acceptReplicatedField?: (c: {
    key: string;
    id: string;
    field: string;
    value: unknown;
    ts: number;
    row: Record<string, any>;
    held: PendingEntry | undefined;
  }) => boolean;
  /**
   * Host: whether a follower's action holds a lock on this field. When it
   * holds none (a field the server stamps, such as a read mark), no
   * acknowledgement will ever retire a mirror of it here: the accepted value
   * lands, no mirror is planted, and a lock held on the cell is dropped.
   * Unset: every field takes a mirror.
   */
  replicatedFieldLocks?: (key: string, field: string) => boolean;
  // Commands that predate the receipt envelope but whose server still answers
  // with a receipt; a terminal rejection there must still be interpreted.
  legacyReceiptActions?: ReadonlySet<string>;
  // Rekey the application's own referencing state when a stub row is superseded
  // by its real server row.
  rekeyExtra?: (draft: any, oldId: string, newId: string) => void;
  detailTables?: Record<string, DetailTableConfig>;
  // The app's rules for the IndexedDB cache (createIdbCache).
  cache?: CacheHooks;
  // Age past which an exclude tombstone is dropped at hydration. Include/field
  // entries are local-first writes awaiting acknowledgement: never expired.
  excludeTombstoneTtlMs?: number;
  // Generic undo: any action with a spec records the cells it changed, and
  // undo writes the old values back through the same action pipeline. Absent
  // = nothing is captured.
  undo?: UndoConfig;
};

// ---------------------------------------------------------------------------
// Store internals installed by the middleware
// ---------------------------------------------------------------------------

/**
 * Sends one dispatch to the server.
 *
 * `commandId` is present only for receipt-aware actions, and the middleware
 * always supplies it — it is the same id the receipt envelope in `result`
 * carries, lifted out so a transport can pass it as its own field. A server
 * that reads the envelope instead can ignore this argument.
 */
export type DispatchFn = (
  action: string,
  args: any,
  patches?: any,
  result?: any,
  commandId?: string,
  /**
   * The locks this send planted (key and lock id). An app that retires locks
   * through its own acknowledgements stamps the acknowledgement on exactly
   * these: a value match alone also takes in a newer write of the same value.
   */
  meta?: {
    locks: ReadonlyArray<{ key: string; lock: string }>;
    /** "args-parity": a drain sends again a row the server already acknowledged, after re-sending an older row whose write rides only in its args (soak 100088). */
    reason?: "args-parity";
  },
) => Promise<any>;
export type MaybePromise<T> = T | Promise<T>;
/** `meta.action` names the action when the write is a user's action (not a sync). */
/** `rollback`: the write is this window's rollback of a refused write (a replication host relays it marked). */
export type IDBWriteFn = (patches: any[], state: any, meta?: { action?: string; ts?: number; unlocked?: Array<{ storeKey: string; recordId: string; field: string }>; recreated?: Array<{ key: string; id: string; ts: number }>; rollback?: true }) => MaybePromise<void>;
/** May return the stamp it stored the row under: a cache that mints a new row's
 *  stamp inside its write transaction (mintOutboxStamp) returns it, and the
 *  window adopts it. A row put again (`opts.keepStamp`) keeps its stamp. */
/** `keepStamp`: the row was put before (that put failed); a cache that mints stamps keeps its own (keptOutboxStamp). */
export type OutboxEnqueueOptions = {
  keepStamp?: boolean;
  /** The row's first put, under an id this page minted: no row with its id is on disk, so the cache need not look for one. */
  fresh?: boolean;
};
export type OutboxEnqueueFn = (entry: OutboxEntry, opts?: OutboxEnqueueOptions) => MaybePromise<void | number>;
export type OutboxRemoveFn = (id: string) => MaybePromise<void>;
export type OutboxLoadFn = () => Promise<OutboxEntry[]>;
/**
 * Rewrite one parked row in a single atomic step: `edit` gets the row as it is
 * on disk and returns the row to store, or undefined to leave it. A row that is
 * gone stays gone. Another window may deliver and remove a row between this
 * window's read and its write, and a plain put would bring the delivered write
 * back to be sent again.
 */
export type OutboxUpdateFn = (id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined) => Promise<void>;

export type PlatformStoreInternals = {
  _setDispatch: (fn: DispatchFn | null, options?: { owner?: object }) => void;
  _clearDispatch: (owner: object) => void;
  _drainOutbox: () => void;
  /** Replication: the host echoed this window's own write (wire to the follower's onOwnEcho). */
  _noteOwnEcho: (updates: ReplicatedWrite[]) => void;
  /** Replication: another window's user write, in the host's order (wire to onPeerWrite; allPlaced on the host). */
  _notePeerWrite: (updates: ReplicatedWrite[], allPlaced: boolean) => void;
  /** Replication, host: a follower's edited fields, applied under mirrored locks (the host runtime calls this). */
  _applyReplicatedFields: (u: ReplicatedWrite) => void;
  /** Replication, host: a follower's write was acknowledged; its mirrored locks land. */
  _notePeerAck: (acks: Array<{ key: string; id: string; field: string; lock: string; at?: number | string }>) => void;
  /** Replication, host: a follower settled these locks with no acknowledgement; the mirrors held for them go. */
  _notePeerSettled: (settled: Array<{ key: string; id: string; field: string; lock: string }>) => void;
  /** A follower window closed: its mirrors that no outbox row carries go. */
  _notePeerGone: (owner: string) => void;
  /** This window's outbox owner id, which a follower names on its writes. */
  _outboxOwnerOf: () => string;
  /** Replication: a window's create of these rows needed a retry; this window's writes of them after it go again. */
  _noteRecreated: (rows: Array<{ key: string; id: string; ts: number }>) => void;
  /** Replication: the highest stamp the host's stream has carried (a snapshot); this window stamps past it. */
  _noteStamp: (ts: number) => void;
  /** Replication, follower: a snapshot from the host is about to apply; its rows never retire this window's own locks. */
  _noteSnapshotRows: (updates: ReplicatedWrite[]) => void;
  /** A host sync relay with cells it shows under its locks: this window's locks on them are held through the apply. */
  _noteHeldRows: (updates: ReplicatedWrite[]) => void;
  _hasBootOutboxDrained: () => boolean;
  _isDispatchWired: () => boolean;
  _setIDBWrite: (fn: IDBWriteFn | null) => void;
  _setOutbox: (
    enqueue: OutboxEnqueueFn | null,
    remove: OutboxRemoveFn | null,
    load: OutboxLoadFn | null,
    /** Without it, a rewrite is a put: safe only where one window writes the outbox. */
    update?: OutboxUpdateFn | null,
  ) => void;
  _clearRuntimeBindings: () => void;
  _setDispatchError: (fn: (action: string, error: unknown, args?: unknown) => void) => void;
  _setStorageHealth: (fn: ((healthy: boolean, elapsedMs: number) => void) | null) => void;
  _setActionTee: (fn: ((actionName: string, patches: any[], state: any, meta?: ActionTeeMeta) => void) | null) => void;
  /** Runs a host's application of a follower's replicated rows; rows it writes are not server-confirmed until a server push. */
  _withRelayedApply?: (fn: () => void) => void;
  _dispatch: (action: string, args: any, patches?: any, result?: any) => Promise<any>;
};
