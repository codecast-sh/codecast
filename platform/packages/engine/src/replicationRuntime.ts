// The running halves of cross-window replication (see replication.ts for the
// protocol and docs/architecture/sync-host.md in the app repo for the design).
//
// Both runtimes are transport-agnostic: they speak through a ReplicationChannel
// (the app supplies BroadcastChannel, a MessagePort, or an in-memory pair in
// tests) and apply state through callbacks the app supplies, so the engine
// never reaches into a concrete store shape.

import type { Patch } from "mutative";
import {
  createFollowerInbox,
  extractReplicationUpdates,
  snapshotEntries,
  snapshotBatches,
  heldBases,
  heldCells,
  heldOwnCells,
  withHeld,
  type ReplicationMessage,
  type ReplicationUpdate,
} from "./replication";
import { SHARD_PENDING_KEY, forEachRow, rowOf } from "./shards";
import type { ActionTeeMeta } from "./types";

/**
 * Run `fn` on a later turn of the event loop; returns a cancel. A snapshot goes
 * out one chunk per turn so the host stays responsive between chunks. Not a
 * timer: a browser throttles chained timers in a hidden tab (Chrome to once a
 * second, and to once a minute after five minutes hidden), and the host of a
 * set of background windows is usually hidden. Paced by timers, one snapshot
 * outlived the follower's hello retry, which restarted it from chunk 0, so the
 * follower never synced and ran solo for good (2026-10-09). A MessageChannel
 * message yields the same way and is not throttled.
 */
export function nextTurn(fn: () => void): () => void {
  if (typeof MessageChannel === "undefined") {
    const timer = setTimeout(fn, 0);
    return () => clearTimeout(timer);
  }
  const { port1, port2 } = new MessageChannel();
  let live = true;
  const close = () => {
    port1.close();
    port2.close();
  };
  port1.onmessage = () => {
    close();
    if (live) fn();
  };
  port2.postMessage(null);
  return () => {
    live = false;
    close();
  };
}

export type ReplicationChannel = {
  post: (msg: ReplicationMessage) => void;
  /** Subscribe; returns unsubscribe. Delivery must be in-order per sender. */
  onMessage: (cb: (msg: ReplicationMessage) => void) => () => void;
};

/** How the app lands updates in its store. MUST apply through the store's
 *  sync machinery (pending protection, no-op bails), never raw assignment.
 *  `origin` names the window whose write produced the updates. */
export type ApplyUpdatesFn = (updates: ReplicationUpdate[], origin: string) => void;

export type ReplicationHostOptions = {
  hostId: string;
  channel: ReplicationChannel;
  getState: () => any;
  replicatedKeys: readonly string[];
  isCollectionKey: (key: string) => boolean;
  /** Apply a follower's mut to the host store (a sync write — the host's own
   *  write-through then persists and re-broadcasts it). */
  applyUpdates: ApplyUpdatesFn;
  /** shardShapeSignature of this build's registry; "" or absent when nothing is large. */
  shape?: string;
  /** A follower's write, about to be applied here: every write this window
   *  made before it is older (wire to the store's _notePeerWrite(updates, true)). */
  onPeerWrite?: (updates: ReplicationUpdate[], origin: string) => void;
};

export type ReplicationHost = {
  /** The write-through tee: call with every store write's patches + post-write
   *  state (the host wraps its IDB write binding with this). Broadcasts the
   *  replicated slice of the write. */
  tee: (patches: readonly Patch[], state: any, meta?: { action?: string; ts?: number; unlocked?: Array<{ storeKey: string; recordId: string; field: string }>; recreated?: Array<{ key: string; id: string; ts: number }>; rollback?: true }) => void;
  /** Current broadcast position (for tests and diagnostics). */
  seq: () => number;
  stop: () => void;
};

// Stamps a message with the sender's shape, only when it has one, so a build
// with nothing sharded sends exactly the messages it always did.
const stamp = <M extends object>(msg: M, shape: string): M => (shape ? { ...msg, shape } : msg);
const shapeOf = (msg: { shape?: string }) => msg.shape ?? "";

export function createReplicationHost(opts: ReplicationHostOptions): ReplicationHost {
  const { hostId } = opts;
  const shape = opts.shape ?? "";
  const channel: ReplicationChannel = {
    post: (msg) => opts.channel.post(stamp(msg, shape)),
    onMessage: (cb) => opts.channel.onMessage(cb),
  };
  let seq = 0;
  let stopped = false;
  // This window takes the host role: cells it shows from the previous host's
  // own unconfirmed writes go back to the server's word unless a lock here
  // holds them (F46). Deferred a turn, so the host runtime is wired first.
  queueMicrotask(() => { if (!stopped) opts.getState()?._noteBecameHost?.(); });
  // The origin attributed to writes flowing through the tee RIGHT NOW. Teed
  // writes are synchronous store commits, so setting this around a mut apply
  // is race-free; everything else is the host's own work.
  let currentOrigin = hostId;
  // The fields the mut being applied named per row: its rebroadcast says the
  // same, not the whole rows the host's sync write produces.
  let currentFields: Map<string, Record<string, string[]> | undefined> | null = null;
  // Per row, the fields a mut wrote: its edited fields and the fields its
  // whole rows' writes named.
  const wroteOf = (u: ReplicationUpdate): Record<string, string[]> | undefined => {
    if (!u.fields && !u.wrote) return undefined;
    const out: Record<string, string[]> = { ...(u.wrote ?? {}) };
    for (const [id, f] of Object.entries(u.fields ?? {})) out[id] = [...new Set([...(out[id] ?? []), ...Object.keys(f ?? {})])];
    return out;
  };
  // A store without _applyReplicatedFields takes edited fields as rows: the
  // host's own row with the fields written over it.
  const mergedRows = (state: any, key: string, fields: Record<string, Record<string, unknown>>) => {
    const out: any[] = [];
    for (const [id, f] of Object.entries(fields)) {
      const row = rowOf(state?.[key], id);
      if (row && typeof row === "object") out.push({ ...row, ...f });
    }
    return out;
  };
  // The stamp of the mut being applied, or of the host's own action.
  let currentTs: number | undefined;
  // The mut being applied is a follower's refused-write rollback.
  let currentRollback = false;
  // The highest write stamp this stream has carried: a resync hands it on.
  let clock = -Infinity;

  const isReplicated = (key: string) => opts.replicatedKeys.includes(key);
  // The collection object last broadcast, per key. A feed push that changes
  // one row replaces the whole table object, so without this every such push
  // would ship every row; with it the tee ships an identity diff.
  const shadows = new Map<string, Record<string, any>>();
  const refreshShadows = (state: any) => {
    for (const key of opts.replicatedKeys) {
      if (!opts.isCollectionKey(key)) continue;
      const table = state?.[key];
      if (table && typeof table === "object") shadows.set(key, table);
    }
  };
  refreshShadows(opts.getState());

  // The rest of each follower's snapshot, as a cancel for its next chunk.
  const snapshots = new Map<string, () => void>();

  const sendSnapshot = (to: string, request: string) => {
    snapshots.get(to)?.();
    snapshots.delete(to);
    const position = seq;
    const batches = snapshotBatches(opts.getState(), opts.replicatedKeys, opts.isCollectionKey);
    let next = batches.next();
    let index = 0;
    const send = () => {
      snapshots.delete(to);
      if (stopped) return;
      const updates = withHeld(opts.getState(), next.value ?? []);
      noteHeld(updates);
      next = batches.next();
      channel.post({ type: "snapshotChunk", hostId, seq: position, to, request, index: index++, done: !!next.done, updates, ...(clock > -Infinity ? { clock } : {}) });
      if (!next.done) snapshots.set(to, nextTurn(send));
    };
    send();
  };

  // `act`: the updates are a user's write (this window's action, or a
  // follower's mut), not a sync: a follower orders its own writes against them.
  const broadcast = (updates: ReplicationUpdate[], origin: string, act: boolean) => {
    if (updates.length === 0) return;
    channel.post({ type: "update", hostId, seq: ++seq, origin, updates, ...(act ? { act: true as const } : {}) });
  };

  const unsubscribe = channel.onMessage((msg) => {
    if (stopped) return;
    // A peer that shards differently would misread this host's state (and
    // this host its writes): it gets no snapshot and its muts are dropped.
    if ((msg.type === "hello" || msg.type === "mut" || msg.type === "ack" || msg.type === "settle" || msg.type === "recreated") && shapeOf(msg) !== shape) return;
    if (msg.type === "recreated") {
      if (msg.hostId !== undefined) return; // a relay of this host's own
      opts.getState()?._noteRecreated?.(msg.rows);
      channel.post({ type: "recreated", from: msg.from, rows: msg.rows, hostId });
      return;
    }
    if (msg.type === "ack") {
      // A follower's write was acknowledged: the mirrors held for it land.
      opts.getState()?._notePeerAck?.(msg.acks);
      return;
    }
    if (msg.type === "bye") {
      // A follower closed: its mirrors that no outbox row carries go.
      opts.getState()?._notePeerGone?.(msg.owner);
      return;
    }
    if (msg.type === "settle") {
      // A follower settled locks with no acknowledgement: the mirrors held for them go.
      opts.getState()?._notePeerSettled?.(msg.settled);
      return;
    }
    if (msg.type === "hello") {
      if (msg.snapshotRequest) {
        sendSnapshot(msg.from, msg.snapshotRequest);
        return;
      }
      const state = opts.getState();
      const held: Record<string, Record<string, string[]>> = {};
      const heldBase: Record<string, Record<string, Record<string, unknown>>> = {};
      const heldOwn: Record<string, Record<string, string[]>> = {};
      const unconfirmed: Record<string, string[]> = {};
      for (const key of opts.replicatedKeys) {
        if (opts.isCollectionKey(key)) {
          const coll = state?.[key];
          const ids = coll && typeof coll === "object" ? Object.keys(coll) : [];
          const un: string[] | undefined = state?._unconfirmedRows?.(key, ids);
          if (un?.length) unconfirmed[key] = un;
        }
        const h = opts.isCollectionKey(key) ? heldCells(state, key) : undefined;
        if (!h) continue;
        held[key] = h;
        const b = heldBases(state, key, h);
        if (b) heldBase[key] = b;
        const o = heldOwnCells(state, key, h);
        if (o) heldOwn[key] = o;
      }
      channel.post({
        type: "snapshot",
        hostId,
        seq,
        to: msg.from,
        entries: snapshotEntries(state, opts.replicatedKeys),
        ...(clock > -Infinity ? { clock } : {}),
        ...(Object.keys(held).length ? { held } : {}),
        ...(Object.keys(heldBase).length ? { heldBase } : {}),
        ...(Object.keys(heldOwn).length ? { heldOwn } : {}),
        ...(Object.keys(unconfirmed).length ? { unconfirmed } : {}),
      });
      return;
    }
    if (msg.type === "mut") {
      // Apply as the mut's author: the store write triggers the tee below,
      // which rebroadcasts these rows to every other window with the right
      // origin so the author can skip its own echo.
      currentOrigin = msg.from;
      currentFields = new Map(msg.updates.map((u) => [u.key, wroteOf(u)]));
      currentTs = msg.updates.find((u) => typeof u.ts === "number")?.ts;
      currentRollback = msg.updates.some((u) => u.rollback);
      try {
        opts.onPeerWrite?.(msg.updates, msg.from);
        // Edited fields land through the store, under mirrored locks that
        // hold the follower's write here until it is echoed or acknowledged;
        // whole rows and removals go to the app's applier as before.
        const store = opts.getState();
        const rest: ReplicationUpdate[] = [];
        for (const u of msg.updates) {
          const { fields, locks: _locks, release: _release, ...plain } = u;
          if ((fields || u.release) && typeof store?._applyReplicatedFields === "function") store._applyReplicatedFields(msg.owner !== undefined ? { ...u, owner: msg.owner } : u);
          else if (fields) plain.upserts = [...(plain.upserts ?? []), ...mergedRows(store, u.key, fields)];
          if (plain.upserts?.length || plain.removes?.length || plain.hasValue) rest.push(plain);
        }
        if (rest.length > 0) {
          // A follower's rows are its optimistic writes: applied here, they are not server-confirmed (rowConfirmed).
          if (typeof store?._withRelayedApply === "function") store._withRelayedApply(() => opts.applyUpdates(rest, msg.from));
          else opts.applyUpdates(rest, msg.from);
        }
      } finally {
        currentOrigin = hostId;
        currentFields = null;
        currentTs = undefined;
        currentRollback = false;
      }
    }
  });

  // Per key and row, the cells last relayed held (a tee or a snapshot). A
  // lock that gains its ack, lands or goes changes no row, yet its cells are
  // the server's word now: they go out as confirmed (no row), so no follower
  // keeps the held value's relayed base as the server's, which a promote would
  // put the cell back on (soak 876).
  const lastHeld = new Map<string, Map<string, string[]>>();
  const freedRows = (patches: readonly Patch[], state: any, updates: ReplicationUpdate[]): ReplicationUpdate[] => {
    if (lastHeld.size === 0 || !patches.some((p) => p.path[0] === "pending" || p.path[0] === SHARD_PENDING_KEY)) return updates;
    const out = [...updates];
    for (const [key, rows] of lastHeld) {
      const ids = new Set(rows.keys());
      const now = heldCells(state, key, ids) ?? {};
      const shipped = new Set(updates.filter((u) => u.key === key).flatMap((u) => (u.upserts ?? []).map((r: any) => String(r?._id))));
      let confirmed: Record<string, string[]> | undefined;
      for (const id of ids) {
        if (shipped.has(id)) continue;
        const gone = (rows.get(id) ?? []).filter((f) => !(now[id] ?? []).includes(f));
        if (gone.length === 0) continue;
        (confirmed ??= {})[id] = gone;
        const left = (rows.get(id) ?? []).filter((f) => !gone.includes(f));
        if (left.length) rows.set(id, left);
        else rows.delete(id);
      }
      if (rows.size === 0) lastHeld.delete(key);
      if (confirmed) out.push({ key, confirmed });
    }
    return out;
  };
  function noteHeld(updates: ReplicationUpdate[]) {
    for (const u of updates) {
      for (const r of u.upserts ?? []) {
        const id = String((r as any)?._id);
        const held = u.held?.[id];
        let rows = lastHeld.get(u.key);
        if (held?.length) {
          if (!rows) lastHeld.set(u.key, (rows = new Map()));
          rows.set(id, held);
        } else if (rows) {
          rows.delete(id);
          if (rows.size === 0) lastHeld.delete(u.key);
        }
      }
    }
  }

  return {
    tee(patches, state, meta) {
      if (stopped) return;
      if (meta?.recreated?.length) channel.post({ type: "recreated", from: hostId, rows: meta.recreated, hostId });
      let updates = extractReplicationUpdates(patches, state, isReplicated, opts.isCollectionKey, {
        shadowOf: (key) => shadows.get(key),
      });
      if (currentFields) {
        const named = currentFields;
        updates = updates.map((u) => {
          const wrote = named.get(u.key);
          if (!wrote || !u.upserts) return u;
          return { ...u, wrote };
        });
      }
      // This window's own cells written with no lock (a forced same-value cell,
      // a no-op): marked, so a follower's older locked write of the same value
      // is not taken as superseded by them (254's rule), and keeps its lock
      // and its place on the wire (soak RC30b mid promote-km 366).
      if (currentOrigin === hostId && meta?.unlocked?.length) {
        const byKey = new Map<string, Record<string, string[]>>();
        for (const c of meta.unlocked) ((byKey.get(c.storeKey) ?? byKey.set(c.storeKey, {}).get(c.storeKey)!)[c.recordId] ??= []).push(c.field);
        updates = updates.map((u) => {
          const cells = byKey.get(u.key);
          return cells ? { ...u, unlocked: { ...u.unlocked, ...cells } } : u;
        });
      }
      const ts = currentOrigin !== hostId ? currentTs : meta?.action ? meta.ts : undefined;
      if (typeof ts === "number" && ts > clock) clock = ts;
      if (typeof ts === "number") updates = updates.map((u) => ({ ...u, ts }));
      // Relayed as a peer write, a follower's rollback stays marked: no window
      // takes it for a write of its own.
      if ((currentOrigin !== hostId && currentRollback) || meta?.rollback) updates = updates.map((u) => ({ ...u, rollback: true as const }));
      updates = withHeld(state, freedRows(patches, state, updates));
      noteHeld(updates);
      broadcast(
        updates,
        currentOrigin,
        currentOrigin !== hostId || !!meta?.action,
      );
      refreshShadows(state);
    },
    seq: () => seq,
    stop() {
      stopped = true;
      for (const cancel of snapshots.values()) cancel();
      snapshots.clear();
      unsubscribe();
    },
  };
}

export type ReplicationFollowerOptions = {
  selfId: string;
  channel: ReplicationChannel;
  replicatedKeys: readonly string[];
  isCollectionKey: (key: string) => boolean;
  /** Apply host updates/snapshot entries to the local store (sync write). */
  applyUpdates: ApplyUpdatesFn;
  /** This window's store state: a completed snapshot removes the rows it
   *  holds that the host's snapshot lacks. */
  getState: () => any;
  /** How long to wait for a snapshot before re-sending hello. */
  helloRetryMs?: number;
  /** Called whenever the follower reaches (true) or loses (false) a synced
   *  stream — the app's "is a host present" signal (solo fallback, badges). */
  onSynced?: (synced: boolean) => void;
  /** The host's rebroadcast of this window's own write: the host has applied
   *  it, so every host row this window takes from here on postdates it. Its
   *  content is not applied (see applyMessages); the app may use the moment,
   *  e.g. to forget values its locks recorded from host rows sent before. */
  onOwnEcho?: (updates: ReplicationUpdate[]) => void;
  /** Another window's user write (the host's action, or a follower's mut it
   *  relays), before it is applied here. It is newer than every write of this
   *  window whose echo came before it (wire to the store's
   *  _notePeerWrite(updates, false), and onOwnEcho to _noteOwnEcho). */
  onPeerWrite?: (updates: ReplicationUpdate[], origin: string) => void;
  /** shardShapeSignature of this build's registry; "" or absent when nothing is large. */
  shape?: string;
  /** Which keys a mut ships as rows and edited fields (default isCollectionKey).
   *  A key outside it ships as its whole value. */
  isMutRowKey?: (key: string) => boolean;
};

export type ReplicationFollower = {
  /** The action tee for this window (wire to _setActionTee): offers the
   *  window's own optimistic writes to the host. */
  mutTee: (actionName: string, patches: readonly Patch[], state: any, meta?: ActionTeeMeta) => void;
  synced: () => boolean;
  stop: () => void;
};

// How far a follower backs its hello off while the only host speaks another shape.
const MISMATCH_RETRY_MAX_MS = 60_000;

/**
 * A follower's action write as a mut. A row the action only edited (patches
 * at [key, id, field]) ships as the fields it wrote, with their values, the
 * ids of the locks they planted and the write's stamp: never the whole row,
 * whose other fields are a moment behind the host's. A row set or removed
 * outright, or edited deeper than a field, ships whole as before. A refused
 * write's rollback (meta.refused) names, per row and field, the value the
 * server refused, so the host releases the mirror it holds on it.
 */
export function buildMutUpdates(
  patches: readonly Patch[],
  state: any,
  isReplicated: (key: string) => boolean,
  isCollectionKey: (key: string) => boolean,
  meta?: ActionTeeMeta,
): ReplicationUpdate[] {
  const updates = extractReplicationUpdates(patches, state, isReplicated, isCollectionKey);
  const edited = new Map<string, Map<string, Record<string, unknown>>>();
  const whole = new Map<string, Set<string>>();
  const added = new Map<string, Set<string>>();
  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length < 2) continue;
    const key = String(path[0]);
    if (!isReplicated(key) || !isCollectionKey(key)) continue;
    const id = String(path[1]);
    if (path.length !== 3) {
      let w = whole.get(key);
      if (!w) whole.set(key, (w = new Set()));
      w.add(id);
      if (path.length === 2 && patch.op === "add") {
        let a = added.get(key);
        if (!a) added.set(key, (a = new Set()));
        a.add(id);
      }
      continue;
    }
    let rows = edited.get(key);
    if (!rows) edited.set(key, (rows = new Map()));
    let f = rows.get(id);
    if (!f) rows.set(id, (f = {}));
    const field = String(path[2]);
    f[field] = (rowOf(state?.[key], id) as any)?.[field];
  }
  const lockIds = new Map<string, string>();
  for (const l of meta?.locks ?? []) if (l.lock !== undefined && !l.membership) lockIds.set(`${l.storeKey}\u0000${l.recordId}\u0000${l.field}`, l.lock);
  const unlockedCells = new Set((meta?.unlocked ?? []).map((c) => `${c.storeKey}\u0000${c.recordId}\u0000${c.field}`));
  const out: ReplicationUpdate[] = [];
  for (const u0 of updates) {
    let u: ReplicationUpdate = typeof meta?.ts === "number" ? { ...u0, ts: meta.ts } : { ...u0 };
    const back = added.get(u.key);
    if (back && u.upserts) {
      const readds = u.upserts.map((row: any) => String(row?._id)).filter((id: string) => back.has(id));
      if (readds.length > 0) u.readds = readds;
    }
    const rows = edited.get(u.key);
    if (rows && u.upserts) {
      const w = whole.get(u.key);
      const fields: Record<string, Record<string, unknown>> = {};
      const locks: Record<string, Record<string, string>> = {};
      const unlocked: Record<string, string[]> = {};
      const upserts: any[] = [];
      for (const row of u.upserts) {
        const id = String(row?._id);
        const f = rows.get(id);
        if (f && !w?.has(id) && Object.keys(f).length > 0) {
          fields[id] = f;
          for (const field of Object.keys(f)) {
            const lock = lockIds.get(`${u.key}\u0000${id}\u0000${field}`);
            if (lock) (locks[id] ??= {})[field] = lock;
            else if (unlockedCells.has(`${u.key}\u0000${id}\u0000${field}`)) (unlocked[id] ??= []).push(field);
          }
        } else upserts.push(row);
      }
      if (Object.keys(fields).length > 0) {
        u.fields = fields;
        if (Object.keys(locks).length > 0) u.locks = locks;
        if (Object.keys(unlocked).length > 0) u.unlocked = unlocked;
        if (u.wrote) {
          const wrote = { ...u.wrote };
          for (const id of Object.keys(fields)) delete wrote[id];
          if (Object.keys(wrote).length > 0) u.wrote = wrote;
          else delete u.wrote;
        }
      }
      if (upserts.length > 0) u.upserts = upserts;
      else delete u.upserts;
    }
    if (meta?.refused) {
      // A rollback restores values; it removes nothing. A refused cell on a
      // row this window does not hold reads as undefined, which the patch
      // walk takes for a removal of the row: the host deleted rows the write
      // only edited, and placed the removal over newer writes (F26).
      delete u.removes;
      // Every refused cell is named, held here or not: the host releases its
      // mirror either way. `fields` carries the fallback only where this
      // window holds the row.
      const release: Record<string, Record<string, unknown>> = {};
      for (const l of meta.refused) {
        if (l.storeKey !== u.key || l.membership || l.recordId === "") continue;
        (release[l.recordId] ??= {})[l.field] = l.value;
      }
      if (Object.keys(release).length > 0) u.release = release;
      if (!u.fields && !u.upserts?.length && !u.release) continue;
      u.rollback = true;
    }
    out.push(u);
  }
  // Refused cells whose rows this window holds none of produce no update
  // above: they still go, as releases, so the host drops its mirrors on them.
  if (meta?.refused) {
    const byKey = new Map<string, Record<string, Record<string, unknown>>>();
    for (const l of meta.refused) {
      if (l.membership || l.recordId === "" || !isReplicated(l.storeKey) || !isCollectionKey(l.storeKey)) continue;
      if (out.some((u) => u.key === l.storeKey)) continue;
      const release = byKey.get(l.storeKey) ?? {};
      (release[l.recordId] ??= {})[l.field] = l.value;
      byKey.set(l.storeKey, release);
    }
    for (const [key, release] of byKey) out.push({ key, release, rollback: true });
  }
  return out;
}

export function createReplicationFollower(opts: ReplicationFollowerOptions): ReplicationFollower {
  const { selfId } = opts;
  const shape = opts.shape ?? "";
  const channel: ReplicationChannel = {
    post: (msg) => opts.channel.post(stamp(msg, shape)),
    onMessage: (cb) => opts.channel.onMessage(cb),
  };
  const inbox = createFollowerInbox<Extract<ReplicationMessage, { type: "update" }>>();
  const baseRetryMs = opts.helloRetryMs ?? 3000;
  let helloRetryMs = baseRetryMs;
  let stopped = false;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSynced = false;
  let requestNumber = 0;
  let snapshotRequest: string | null = null;
  let snapshot: { hostId: string; seq: number; nextIndex: number } | null = null;

  const isReplicated = (key: string) => opts.replicatedKeys.includes(key);

  // Row ids of the snapshot being received, per collection key.
  let snapshotIds: Map<string, Set<string>> | null = null;
  const noteSnapshot = (updates: readonly ReplicationUpdate[]) => {
    snapshotIds ??= new Map();
    for (const u of updates) {
      if (!opts.isCollectionKey(u.key)) continue;
      let ids = snapshotIds.get(u.key);
      if (!ids) snapshotIds.set(u.key, (ids = new Set()));
      for (const row of u.upserts ?? []) if (row?._id != null) ids.add(String(row._id));
    }
  };
  // A snapshot is the host's whole replicated slice: once it is complete, a
  // row this window holds that the host lacks goes (a row a dead host
  // broadcast but never made durable must not outlive it here). The app's
  // applier still keeps a row its own include lock holds.
  const dropAbsent = (hostId: string) => {
    const seen = snapshotIds ?? new Map<string, Set<string>>();
    snapshotIds = null;
    const state = opts.getState();
    const updates: ReplicationUpdate[] = [];
    for (const key of opts.replicatedKeys) {
      if (!opts.isCollectionKey(key)) continue;
      const now = seen.get(key);
      const removes: string[] = [];
      forEachRow(state?.[key], (_row, id) => { if (!now?.has(id)) removes.push(id); });
      if (removes.length > 0) updates.push({ key, removes });
    }
    if (updates.length > 0) opts.applyUpdates(updates, hostId);
  };

  const publishSynced = () => {
    const now = inbox.synced();
    if (now !== lastSynced) {
      lastSynced = now;
      opts.onSynced?.(now);
    }
  };

  const armHelloRetry = () => {
    if (helloTimer) clearTimeout(helloTimer);
    helloTimer = setTimeout(() => {
      if (!stopped && !inbox.synced()) requestSnapshot();
    }, helloRetryMs);
  };

  const requestSnapshot = () => {
    if (stopped) return;
    inbox.reset();
    snapshot = null;
    snapshotIds = null;
    mismatchedSinceHello = false;
    snapshotRequest = `${selfId}:${++requestNumber}`;
    publishSynced();
    armHelloRetry();
    channel.post({ type: "hello", from: selfId, snapshotRequest });
  };

  // A host that shards differently: never read it. Drop out of sync (the app
  // runs solo) and ask again later, less and less often.
  let mismatchedSinceHello = false;
  const onShapeMismatch = () => {
    if (inbox.synced() || snapshot) {
      inbox.reset();
      snapshot = null;
      publishSynced();
    }
    if (mismatchedSinceHello) return;
    mismatchedSinceHello = true;
    helloRetryMs = Math.min(helloRetryMs * 2, MISMATCH_RETRY_MAX_MS);
    armHelloRetry();
  };

  const finishSnapshot = () => {
    helloRetryMs = baseRetryMs;
    snapshot = null;
    snapshotRequest = null;
    if (helloTimer) clearTimeout(helloTimer);
    helloTimer = null;
    publishSynced();
  };

  const applyMessages = (messages: Array<Extract<ReplicationMessage, { type: "update" }>>) => {
    for (const m of messages) {
      // Skip the content of our own echoed writes: our pending protection
      // already holds these values, and re-applying them through the sync path
      // would retire the field locks early (a value match reads as an echo),
      // reopening the stale-push window the locks exist to close.
      if (m.origin === selfId) {
        // Except the rollback of our own refused write, applied as the host
        // shows it now: our lock on the cell is gone, so a relay that reached
        // us after the refusal (the host's mirror of the refused value) may
        // have put it back, and this echo is the only word that follows (881).
        const rolledBack = m.updates.filter((u) => u.rollback);
        const echoed = rolledBack.length ? m.updates.filter((u) => !u.rollback) : m.updates;
        if (echoed.length) opts.onOwnEcho?.(echoed);
        if (rolledBack.length === 0) continue;
        opts.getState()?._noteHeldRows?.(rolledBack);
        opts.applyUpdates(rolledBack, m.origin);
        continue;
      }
      opts.getState()?._noteRelayedRows?.(m.updates);
      if (m.act) opts.onPeerWrite?.(m.updates, m.origin);
      // A sync relay can carry cells the host shows under its locks: this
      // window's own locks on them are held through the apply (F35).
      // So can the host's own rollback of a refused write: none of its values
      // is the server's word on this window's locks.
      else if (m.updates.some((u) => u.held || u.rollback)) opts.getState()?._noteHeldRows?.(m.updates);
      opts.applyUpdates(m.updates, m.origin);
    }
  };

  const unsubscribe = channel.onMessage((msg) => {
    if (stopped) return;
    if ((msg.type === "update" || msg.type === "snapshot" || msg.type === "snapshotChunk") && shapeOf(msg) !== shape) {
      if (msg.type === "update" || msg.to === selfId) onShapeMismatch();
      return;
    }
    if (msg.type === "recreated") {
      // The host's relay of a retried create (its own, or a follower's).
      if (msg.hostId !== undefined && msg.from !== selfId && shapeOf(msg) === shape) opts.getState()?._noteRecreated?.(msg.rows);
      return;
    }
    if (msg.type === "update") {
      // Backing off from a host of another shape, and one of ours speaks: ask it now.
      if (helloRetryMs !== baseRetryMs && !inbox.synced() && !snapshot) {
        helloRetryMs = baseRetryMs;
        requestSnapshot();
        return;
      }
      if (snapshot && msg.hostId !== snapshot.hostId) {
        requestSnapshot();
        return;
      }
      const res = inbox.onUpdate(msg);
      if (res.action === "resync") {
        publishSynced();
        requestSnapshot();
        return;
      }
      applyMessages(res.messages);
      publishSynced();
      return;
    }
    if (msg.type === "snapshotChunk") {
      if (msg.to !== selfId || msg.request !== snapshotRequest) return;
      if (!snapshot) snapshot = { hostId: msg.hostId, seq: msg.seq, nextIndex: 0 };
      if (msg.hostId !== snapshot.hostId || msg.seq !== snapshot.seq || msg.index !== snapshot.nextIndex) {
        requestSnapshot();
        return;
      }
      snapshot.nextIndex++;
      armHelloRetry();
      if (typeof msg.clock === "number") opts.getState()?._noteStamp?.(msg.clock);
      const chunk = msg.updates.filter((u) => isReplicated(u.key));
      noteSnapshot(chunk);
      opts.getState()?._noteRelayedRows?.(chunk);
      opts.getState()?._noteSnapshotRows?.(chunk);
      opts.applyUpdates(chunk, msg.hostId);
      if (msg.done) {
        const res = inbox.onSnapshot(msg);
        if (res.action === "resync") {
          requestSnapshot();
          return;
        }
        dropAbsent(msg.hostId);
        applyMessages(res.messages);
        finishSnapshot();
      }
      return;
    }
    if (msg.type === "snapshot") {
      if (msg.to !== selfId || snapshotRequest === null) return;
      const res = inbox.onSnapshot(msg);
      if (res.action === "resync") {
        requestSnapshot();
        return;
      }
      if (typeof msg.clock === "number") opts.getState()?._noteStamp?.(msg.clock);
      // The snapshot is one big upsert overlay: every replicated key's full
      // value, applied through the same sync machinery as live updates.
      const updates: ReplicationUpdate[] = [];
      for (const [key, value] of Object.entries(msg.entries)) {
        if (!isReplicated(key)) continue;
        if (opts.isCollectionKey(key)) {
          const held = msg.held?.[key];
          const heldBase = msg.heldBase?.[key];
          const heldOwn = msg.heldOwn?.[key];
          const unconfirmed = msg.unconfirmed?.[key];
          updates.push({ key, upserts: Object.values(value ?? {}), ...(held ? { held } : {}), ...(heldBase ? { heldBase } : {}), ...(heldOwn ? { heldOwn } : {}), ...(unconfirmed ? { unconfirmed } : {}) });
        } else {
          updates.push({ key, value, hasValue: true });
        }
      }
      noteSnapshot(updates);
      opts.getState()?._noteRelayedRows?.(updates);
      opts.getState()?._noteSnapshotRows?.(updates);
      opts.applyUpdates(updates, msg.hostId);
      dropAbsent(msg.hostId);
      applyMessages(res.messages);
      finishSnapshot();
    }
  });

  requestSnapshot();
  // This window's outbox owner, named on its writes and in its goodbye, so the host can tell when the window
  // that made a mirrored write is gone.
  const ownerId = (): string | undefined => {
    try {
      const id = opts.getState()?._outboxOwnerOf?.();
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    mutTee(_actionName, patches, state, meta) {
      if (stopped) return;
      if (meta?.acked?.length) channel.post({ type: "ack", from: selfId, acks: meta.acked });
      if (meta?.settled?.length) channel.post({ type: "settle", from: selfId, settled: meta.settled });
      if (meta?.recreated?.length) channel.post({ type: "recreated", from: selfId, rows: meta.recreated });
      const updates = buildMutUpdates(patches, state, isReplicated, opts.isMutRowKey ?? opts.isCollectionKey, meta);
      if (updates.length > 0) {
        const owner = ownerId();
        channel.post({ type: "mut", from: selfId, updates, ...(owner !== undefined ? { owner } : {}) });
      }
    },
    synced: () => inbox.synced(),
    stop() {
      if (!stopped) {
        const owner = ownerId();
        if (owner !== undefined) channel.post({ type: "bye", from: selfId, owner });
      }
      stopped = true;
      if (helloTimer) clearTimeout(helloTimer);
      unsubscribe();
      if (lastSynced) opts.onSynced?.(false);
    },
  };
}
