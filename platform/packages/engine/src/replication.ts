// Cross-window replication for a local-first store: one window (the sync
// host) owns the server subscriptions and IndexedDB, every other window (a
// follower) mirrors the replicated slice of its state over a broadcast
// transport. See docs/architecture/sync-host.md in the application repo.
//
// This module is pure protocol + extraction. It knows nothing about
// BroadcastChannel, Web Locks, React, or Convex — the application wires those.
// The seam it builds on: mutativeMiddleware hands EVERY store write's patch
// list to the IDB write-through binding, so a host can tee row-level updates
// for the replicated keys out of the same stream that already drives
// persistence.

import type { Patch } from "mutative";
import { diffRows, flatRows, forEachLock, isSharded, rowOf, rowsOf } from "./shards";
import { sameShape, seenValue } from "./syncProtocol";

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Row-level changes for one store key, derived from a write's patches. */
export type ReplicationUpdate = {
  key: string;
  /** Collection keys: full rows to upsert (read from post-write state). */
  upserts?: any[];
  /** Collection keys: row ids removed by this write. */
  removes?: string[];
  /** Collection keys: for an upserted row whose write named its fields, the
   *  fields it changed (a row absent here was written whole). */
  wrote?: Record<string, string[]>;
  /** A follower's mut: rows it only edited, as the fields it wrote and their
   *  values (never the whole row: the follower's copy of every other field
   *  is a moment behind the host's). The host applies them under mirrored
   *  locks (`locks` names each one's id), so its screen holds the write
   *  until the server echoes it or the follower's acknowledgement lands it. */
  fields?: Record<string, Record<string, unknown>>;
  /** Per edited row and field, the id of the follower's lock: the host's
   *  mirror takes the same id. */
  locks?: Record<string, Record<string, string>>;
  /** A follower's refused write, rolled back there: per row and field, the
   *  value the server refused. The host releases the mirror it holds on that
   *  value and takes `fields` without locking them. */
  release?: Record<string, Record<string, unknown>>;
  /** Per row, fields of `fields` the follower wrote with no lock (a same-value
   *  edit, forced or no-op): the host takes the value and holds no mirror. */
  unlocked?: Record<string, string[]>;
  /** A refused write's rollback in the window that made it: what that window
   *  fell back to, never a write of its own. No window places it as a writer
   *  of its cells or settles a lock by it. */
  rollback?: true;
  /** Rows the follower's write added whole where it held none (a create, or a
   *  row put back after a removal): the host's applier decides what that means. */
  readds?: string[];
  /** A user write's outbox stamp (act updates and muts): a window that
   *  receives it moves its own stamps past it. */
  ts?: number;
  /** Non-collection keys: the whole new value. */
  value?: any;
  /** Distinguishes `value: undefined` (key cleared) from "no value field". */
  hasValue?: boolean;
  /** Collection keys, from a host: per upserted row, the fields it shows
   *  under a lock not yet landed (its own write or its mirror of a
   *  follower's). The value there is a window's write the server has not
   *  confirmed, never the server's word: no window settles, records or
   *  restores a lock by it (F35). A lock that saw the server hold the value
   *  shown does not name its cell. */
  held?: Record<string, string[]>;
  /** Per held cell (`held`), the server's value under the host's lock (its
   *  base; SEEN_ABSENT for an absent field) when the host knows it. A window
   *  that writes over the held value takes this as its own lock's base, so a
   *  refusal restores the server's value, never the unconfirmed one (F45). */
  heldBase?: Record<string, Record<string, unknown>>;
  /** The held cells under the host's own lock (not its mirror of a follower's
   *  write): if that host dies, the write dies with it unless its row is on
   *  disk, and a window that takes the host role settles those cells (F46). */
  heldOwn?: Record<string, string[]>;
  /** Per row, cells a host relayed held that the server has since confirmed (its lock acked, landed or gone): no row comes with them. */
  confirmed?: Record<string, string[]>;
  /** Collection keys, from a host: the upserted rows it has had no server push of since it booted (shown from the shared cache). A follower treats them so too: a same-value edit of one is sent (sameValueWrites). */
  unconfirmed?: string[];
};

/** The held cells the host shows under its own lock, not a mirror (ReplicationUpdate.heldOwn). */
export function heldOwnCells(state: any, key: string, held: Record<string, string[]>): Record<string, string[]> | undefined {
  let out: Record<string, string[]> | undefined;
  forEachLock(state, key, (lockKey, entry) => {
    if (entry?.type !== "field" || entry.mirror) return;
    const rest = lockKey.slice(key.length + 1);
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) return;
    const id = rest.slice(0, colon);
    const field = rest.slice(colon + 1);
    if (held[id]?.includes(field)) ((out ??= {})[id] ??= []).push(field);
  });
  return out;
}

/** The server's value under each held cell's lock (ReplicationUpdate.heldBase), where known. */
export function heldBases(state: any, key: string, held: Record<string, string[]>): Record<string, Record<string, unknown>> | undefined {
  let out: Record<string, Record<string, unknown>> | undefined;
  forEachLock(state, key, (lockKey, entry) => {
    if (entry?.type !== "field") return;
    const rest = lockKey.slice(key.length + 1);
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) return;
    const id = rest.slice(0, colon);
    const field = rest.slice(colon + 1);
    if (!held[id]?.includes(field)) return;
    const base = entry.seen?.length ? entry.seen[entry.seen.length - 1] : entry.base;
    if (base === undefined) return;
    ((out ??= {})[id] ??= {})[field] = base;
  });
  return out;
}

/**
 * The cells of `ids` (every row when absent) that `state` shows under a field
 * lock not yet landed, unless the server was seen holding that value: a value
 * no server has confirmed (ReplicationUpdate.held).
 */
export function heldCells(state: any, key: string, ids?: ReadonlySet<string>): Record<string, string[]> | undefined {
  let out: Record<string, string[]> | undefined;
  const coll = state?.[key];
  forEachLock(state, key, (lockKey, entry) => {
    // Landed, or acknowledged with the app's record of it (PendingEntry.ack):
    // the server stored that write.
    if (entry?.type !== "field" || entry.landed) return;
    if (Array.isArray(entry.ack) ? entry.ack.length > 0 : entry.ack != null) return;
    // The server's newest word under the lock is the value shown: the server
    // holds it, so that cell is the server's word too.
    const seen = entry.seen;
    if (seen?.length && sameShape(seenValue(seen[seen.length - 1]), entry.value)) return;
    const rest = lockKey.slice(key.length + 1);
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) return;
    const id = rest.slice(0, colon);
    if (ids && !ids.has(id)) return;
    const field = rest.slice(colon + 1);
    // The row shows something other than the lock's write (an applier wrote
    // the server's value over it): that value is not this lock's.
    const row = coll && typeof coll === "object" ? (rowOf(coll, id) as Record<string, unknown> | undefined) : undefined;
    if (row && !sameShape(row[field], entry.value)) return;
    ((out ??= {})[id] ??= []).push(field);
  });
  return out;
}

/** `updates` with each collection update's held cells named, as `state` shows them. */
export function withHeld(state: any, updates: ReplicationUpdate[]): ReplicationUpdate[] {
  return updates.map((u) => {
    if (!u.upserts?.length) return u;
    const ids = new Set<string>();
    for (const row of u.upserts) if (row?._id != null) ids.add(String(row._id));
    const unconfirmed: string[] | undefined = state?._unconfirmedRows?.(u.key, [...ids]);
    const un = unconfirmed?.length ? { unconfirmed } : {};
    const held = heldCells(state, u.key, ids);
    if (!held) return unconfirmed?.length ? { ...u, ...un } : u;
    const heldBase = heldBases(state, u.key, held);
    const heldOwn = heldOwnCells(state, u.key, held);
    return { ...u, held, ...(heldBase ? { heldBase } : {}), ...(heldOwn ? { heldOwn } : {}), ...un };
  });
}

/**
 * `shape` is the sender's shardShapeSignature (shards.ts), present only when
 * the sender holds some key sharded. Peers whose shapes differ do not read
 * each other's messages (an absent shape is "").
 */
type Shaped = { shape?: string };

export type ReplicationMessage =
  /** Follower asks the host for a snapshot (also: host re-announce probe). */
  | ({ type: "hello"; from: string; snapshotRequest?: string } & Shaped)
  /** Host answers one follower (`to`) with the full replicated slice. */
  | ({ type: "snapshot"; hostId: string; seq: number; to: string; entries: Record<string, any>; clock?: number; held?: Record<string, Record<string, string[]>>; heldBase?: Record<string, Record<string, Record<string, unknown>>>; heldOwn?: Record<string, Record<string, string[]>>; unconfirmed?: Record<string, string[]> } & Shaped)
  | ({ type: "snapshotChunk"; hostId: string; seq: number; to: string; request: string; index: number; done: boolean; updates: ReplicationUpdate[]; clock?: number } & Shaped)
  /** Host broadcast of a write's replicated changes. `origin` is the window
   *  the write came from (the host itself, or the follower whose `mut` this
   *  rebroadcasts) so the origin can skip re-applying its own write. */
  | ({ type: "update"; hostId: string; seq: number; origin: string; updates: ReplicationUpdate[]; act?: true } & Shaped)
  /** A follower's own optimistic write, offered to the host to apply + relay. */
  | ({ type: "mut"; from: string; updates: ReplicationUpdate[]; owner?: string } & Shaped)
  | { type: "bye"; from: string; owner: string }
  /** A follower's write was acknowledged: the host lands its mirrored locks. */
  | ({ type: "ack"; from: string; acks: ReplicationAck[] } & Shaped)
  /** A follower settled locks of its writes with no acknowledgement (a newer write took the cells): the host releases its mirrors of them. */
  | ({ type: "settle"; from: string; settled: ReplicationSettle[] } & Shaped)
  /** A window's create of these rows needed a retry before it landed: every
   *  window re-parks its writes of them made after the create. A follower
   *  posts it to the host, which relays it (`from` names the origin). */
  | ({ type: "recreated"; from: string; rows: Array<{ key: string; id: string; ts: number }>; hostId?: string } & Shaped);

/** One lock a follower settled without an acknowledgement. */
export type ReplicationSettle = { key: string; id: string; field: string; lock: string };

/** One acknowledged lock of a follower's write, at the row version the ack named. */
export type ReplicationAck = { key: string; id: string; field: string; lock: string; at?: number | string };

// ---------------------------------------------------------------------------
// Patch extraction
// ---------------------------------------------------------------------------

/**
 * Distill one write's patches into row-level updates for the replicated keys.
 *
 * Values are read from the post-write state, not from the patches: a patch can
 * be arbitrarily deep ("push one comment onto row X's list"), and re-applying
 * deep patches on the far side would depend on the receiver holding the exact
 * same prior state. Whole rows are self-contained; applying them through the
 * receiver's syncTable/pending machinery is order-safe and idempotent.
 *
 * `isCollectionKey` decides row shape (id-keyed map) vs whole-value; the
 * application derives both sets from its registry.
 */
export function extractReplicationUpdates(
  patches: readonly Patch[],
  state: any,
  isReplicatedKey: (key: string) => boolean,
  isCollectionKey: (key: string) => boolean,
  opts?: {
    /**
     * The collection as last broadcast, per key. With it, a whole-collection
     * replace ships only the rows whose object identity changed and emits real
     * removals; without it, every row ships (a follower's first contact).
     * applySyncTable preserves row identity whenever nothing rendered changed,
     * so identity is a free, exact change signal.
     */
    shadowOf?: (key: string) => Record<string, any> | undefined;
  },
): ReplicationUpdate[] {
  // key → collected changes; Maps preserve first-touch order.
  const collections = new Map<string, { ids: Set<string>; removes: Set<string>; whole: boolean; fields: Map<string, Set<string> | null> }>();
  const values = new Set<string>();

  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length < 1) continue;
    const key = String(path[0]);
    if (!isReplicatedKey(key)) continue;

    if (!isCollectionKey(key)) {
      values.add(key);
      continue;
    }

    let entry = collections.get(key);
    if (!entry) collections.set(key, (entry = { ids: new Set(), removes: new Set(), whole: false, fields: new Map() }));

    if (path.length === 1) {
      // The whole collection was replaced — the common case: every feed push
      // that changes a row assigns a fresh table object. The patch alone says
      // nothing about which rows changed; the caller's shadow (opts.shadowOf)
      // turns this into an identity diff with real removals. Without a shadow
      // every row ships.
      entry.whole = true;
      continue;
    }

    const rowId = String(path[1]);
    if (patch.op === "remove" && path.length === 2) {
      entry.removes.add(rowId);
      entry.ids.delete(rowId);
    } else {
      entry.ids.add(rowId);
      entry.removes.delete(rowId);
      // Which fields: a patch below the row names one; a whole-row write all.
      const named = entry.fields.get(rowId);
      if (path.length >= 3 && named !== null) {
        if (named) named.add(String(path[2]));
        else entry.fields.set(rowId, new Set([String(path[2])]));
      } else entry.fields.set(rowId, null);
    }
  }

  const updates: ReplicationUpdate[] = [];
  for (const [key, entry] of collections) {
    const table = state?.[key] ?? {};
    const upserts: any[] = [];
    if (entry.whole) {
      const shadow = opts?.shadowOf?.(key);
      if (shadow && (isSharded(table) || isSharded(shadow))) {
        diffRows(shadow, table, (id, _before, after) => {
          if (after !== undefined) upserts.push(after);
          else entry.removes.add(id);
        });
      } else if (shadow) {
        for (const id in table) {
          if (table[id] !== shadow[id]) upserts.push(table[id]);
        }
        for (const id in shadow) {
          if (table[id] === undefined) entry.removes.add(id);
        }
      } else {
        for (const row of rowsOf(table)) upserts.push(row);
      }
    } else {
      const sharded = isSharded(table);
      for (const id of entry.ids) {
        const row = sharded ? rowOf(table, id) : table[id];
        // A row written then removed in the same batch lands in removes only.
        if (row !== undefined) upserts.push(row);
        else entry.removes.add(id);
      }
    }
    const removes = [...entry.removes];
    if (upserts.length === 0 && removes.length === 0) continue;
    let wrote: Record<string, string[]> | undefined;
    if (!entry.whole) {
      for (const row of upserts) {
        const named = entry.fields.get(String(row?._id));
        if (named) (wrote ??= {})[String(row._id)] = [...named];
      }
    }
    updates.push({
      key,
      ...(upserts.length > 0 ? { upserts } : {}),
      ...(removes.length > 0 ? { removes } : {}),
      ...(wrote ? { wrote } : {}),
    });
  }
  for (const key of values) {
    const value = state?.[key];
    // A container never goes on the wire, even for a key the app calls a value.
    updates.push({ key, value: isSharded(value) ? flatRows(value) : value, hasValue: true });
  }
  return updates;
}

/** The full replicated slice, for a snapshot answer. */
export function snapshotEntries(
  state: any,
  replicatedKeys: readonly string[],
): Record<string, any> {
  const entries: Record<string, any> = {};
  for (const key of replicatedKeys) {
    const value = state?.[key];
    // A sharded collection goes out as the flat id map a peer reads.
    if (value !== undefined) entries[key] = isSharded(value) ? flatRows(value) : value;
  }
  return entries;
}

export function* snapshotBatches(
  state: any,
  replicatedKeys: readonly string[],
  isCollectionKey: (key: string) => boolean,
  maxRows = 256,
): Generator<ReplicationUpdate[]> {
  let batch: ReplicationUpdate[] = [];
  let count = 0;
  for (const key of replicatedKeys) {
    const value = state?.[key];
    if (value === undefined) continue;
    if (isCollectionKey(key)) {
      let upserts: any[] = [];
      const rows: any[] = isSharded(value) ? rowsOf(value) : [];
      if (!isSharded(value)) for (const id in value) rows.push(value[id]);
      for (const row of rows) {
        upserts.push(row);
        count++;
        if (count === maxRows) {
          batch.push({ key, upserts });
          yield batch;
          batch = [];
          upserts = [];
          count = 0;
        }
      }
      if (upserts.length) batch.push({ key, upserts });
    } else {
      batch.push({ key, value: isSharded(value) ? flatRows(value) : value, hasValue: true });
      count++;
    }
    if (count >= maxRows || batch.length >= 8) {
      yield batch;
      batch = [];
      count = 0;
    }
  }
  if (batch.length) yield batch;
}

// ---------------------------------------------------------------------------
// Follower ordering: seq tracking + pre-snapshot buffering
// ---------------------------------------------------------------------------

type SeqStamped = { hostId: string; seq: number };

export type FollowerInboxResult<TMsg> =
  /** Apply these messages now, in order (empty: buffered or duplicate). */
  | { action: "apply"; messages: TMsg[] }
  /** State is unreconstructable from the stream — request a fresh snapshot.
   *  The inbox has already reset itself and buffers until one arrives. */
  | { action: "resync" };

export type FollowerInbox<TMsg extends SeqStamped> = {
  reset: () => void;
  onUpdate: (msg: TMsg) => FollowerInboxResult<TMsg>;
  /** A snapshot landed: adopt its position. Returns buffered messages newer
   *  than the snapshot to replay, or "resync" when the buffer itself has a
   *  gap (messages were lost while the snapshot was in flight). */
  onSnapshot: (snap: SeqStamped) => FollowerInboxResult<TMsg>;
  synced: () => boolean;
  hostId: () => string | null;
  lastSeq: () => number;
};

/**
 * Order/gap bookkeeping for one follower. The transport delivers in order per
 * sender (BroadcastChannel guarantees this), so the irregularities are: a
 * missed message (frozen window, channel churn), a host restart (new hostId),
 * and the boot window before the first snapshot. Anything unaccountable
 * degrades to "resync" — a fresh snapshot is always a correct recovery.
 */
export function createFollowerInbox<TMsg extends SeqStamped>(
  maxBuffer = 1000,
): FollowerInbox<TMsg> {
  let hostId: string | null = null;
  let lastSeq = 0;
  let synced = false;
  let buffer: TMsg[] = [];

  const reset = (): { action: "resync" } => {
    hostId = null;
    lastSeq = 0;
    synced = false;
    buffer = [];
    return { action: "resync" };
  };

  return {
    reset,
    onUpdate(msg) {
      if (!synced) {
        buffer.push(msg);
        // An unbounded buffer while no snapshot arrives is a leak; drop and
        // start over — the eventual snapshot supersedes everything dropped.
        if (buffer.length > maxBuffer) return reset();
        return { action: "apply", messages: [] };
      }
      if (msg.hostId !== hostId) return reset();
      if (msg.seq <= lastSeq) return { action: "apply", messages: [] };
      if (msg.seq !== lastSeq + 1) return reset();
      lastSeq = msg.seq;
      return { action: "apply", messages: [msg] };
    },
    onSnapshot(snap) {
      const replay = buffer
        .filter((m) => m.hostId === snap.hostId && m.seq > snap.seq)
        .sort((a, b) => a.seq - b.seq);
      // The buffered tail must continue the snapshot contiguously; a hole
      // means an update was lost while the snapshot was in flight.
      let seq = snap.seq;
      for (const m of replay) {
        if (m.seq !== seq + 1) return reset();
        seq = m.seq;
      }
      hostId = snap.hostId;
      lastSeq = seq;
      synced = true;
      buffer = [];
      return { action: "apply", messages: replay };
    },
    synced: () => synced,
    hostId: () => hostId,
    lastSeq: () => lastSeq,
  };
}
