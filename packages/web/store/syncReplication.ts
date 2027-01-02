// Cross-window replication wiring: election, transport, and the store hookup
// for the sync-host design (docs/architecture/sync-host.md).
//
// Exactly one window per origin is the elected sync host — it mounts the
// global feeders (gated on `syncRole` in the store), owns IndexedDB
// write-through, and broadcasts every write to the replicated slice. Every
// other window is a follower: feeders skipped, no state write-through, shared
// slice applied from the host's broadcasts, its own optimistic writes offered
// back as muts.
//
// Roles are safety-first: every window BOOTS as host (today's behavior) and
// demotes to follower only on evidence — a snapshot from a living host. A
// follower that loses its host falls back to host behavior ("solo") until a
// host answers again, so no window can be starved by a dead or absent host.
// Election uses the Web Locks API: the lock holder is the one elected host;
// the lock releasing (window closed, crashed) promotes the next eligible
// window automatically.

import { overlayReplicatedPullRequests } from "../lib/cardPullRequestRows";
import {
  createReplicationFollower,
  createReplicationHost,
  type ActionTeeMeta,
  type ReplicationChannel,
  type ReplicationFollower,
  type ReplicationHost,
  type ReplicationUpdate,
} from "@platform/engine";
import { followerTees, offerRows, type FollowerTee } from "./hostOffer";
import { useInboxStore, hasSyncRegistryEntry, syncLogScopeMetaKey, SESSIONS_PRESERVE_FIELDS, whenCacheHydrated } from "./inboxStore";
import { noteEvictedRows } from "./idbCollectionDiff";
import { INBOX_FACT_FIELDS } from "@codecast/shared/contracts";
import { CACHE_SCHEMA_VERSION, writePatchesToIDB } from "./idbCache";
import { followerPersistencePatches } from "./followerPersistence";
import { withLiveShadow } from "./liveShadow";
import { lockEntries } from "./pendingLocks";
import { syncTransaction } from "./syncTransaction";
import type { GestureMessage } from "./gestureBridge";
import {
  isMutRowKey,
  isReplicatedCollectionKey,
  REPLICATED_STORE_KEYS,
} from "./clientSyncRegistry";

// Election and transport are scoped to the account the window acts for: a
// host and its followers share one principal by construction, so a window
// that just signed in as someone else can never take a snapshot, an update or
// a mut from the previous account's host, and needs no per-message check.
// They are scoped to the store's schema too. After a deploy, windows run
// different builds until each reloads, and a host from an older build never
// mounts the feeders of a collection added since: its followers would wait on
// that collection forever. Every collection change bumps the schema version,
// so windows that cannot share a store elect separate hosts.
const LOCK_NAME = "codecast-sync-host";
const CHANNEL_NAME = "codecast-replication-v1";
export function replicationLockName(principalId: string): string {
  return `${LOCK_NAME}:${CACHE_SCHEMA_VERSION}:${principalId}`;
}
export function replicationChannelName(principalId: string): string {
  return `${CHANNEL_NAME}:${CACHE_SCHEMA_VERSION}:${principalId}`;
}

/**
 * The replication channel over BroadcastChannel. A message addressed to one
 * window (a snapshot, `to`) travels on that window's own channel, so only
 * the window that asked decodes it. On the shared channel every window
 * structured-cloned every other window's snapshot: ~100 MB each, 0.5 to 1 s
 * of main thread per copy, and a dev reload that brings back F windows at
 * once cost F² of them (2026-10-09). The follower inbox orders by seq and
 * buffers until its snapshot lands, so the two channels need no shared order.
 */
export function replicationTransport(name: string, selfId: string): { channel: ReplicationChannel; close: () => void } {
  const addressed = (to: string) => `${name}:to:${to}`;
  const shared = new BroadcastChannel(name);
  const own = new BroadcastChannel(addressed(selfId));
  const outboxes = new Map<string, BroadcastChannel>();
  const outbox = (to: string) => {
    let bc = outboxes.get(to);
    if (!bc) outboxes.set(to, (bc = new BroadcastChannel(addressed(to))));
    return bc;
  };
  const channel: ReplicationChannel = {
    post: (msg) => {
      try {
        ("to" in msg ? outbox(msg.to) : shared).postMessage(msg);
        // A snapshot answers one request; its outbox is not needed after it.
        if ("to" in msg && (msg.type === "snapshot" || msg.done)) {
          outboxes.get(msg.to)?.close();
          outboxes.delete(msg.to);
        }
      } catch (error) {
        // A non-cloneable value in a row is a bug upstream; replication must
        // never take the write path down with it.
        console.error("[replication] failed to post", error);
      }
    },
    onMessage: (cb) => {
      const handler = (e: MessageEvent) => cb(e.data);
      shared.addEventListener("message", handler);
      own.addEventListener("message", handler);
      return () => {
        shared.removeEventListener("message", handler);
        own.removeEventListener("message", handler);
      };
    },
  };
  return {
    channel,
    close: () => {
      shared.close();
      own.close();
      for (const bc of outboxes.values()) bc.close();
      outboxes.clear();
    },
  };
}
// A follower with no synced stream for this long acts as its own host (solo)
// until a snapshot arrives. Covers: no other window, a wedged host, a palette
// or people window running with the app closed.
const SOLO_FALLBACK_MS = 8000;

/**
 * Run `ask` once this window's disk cache has landed (`hydrated` settles), or
 * after `capMs` if the disk never answers; at most once, never after cancel.
 * A follower asks its host for a snapshot only then. Asked at once, the
 * snapshot (394 chunks, about 4 s of main thread on a busy account) landed on
 * a store IndexedDB had not filled yet, so every row it carried was a change
 * that woke every subscriber, and the deferred reads that would have painted
 * the page from disk in 2 s waited behind it until 8 s (ct-113945). After
 * hydration most snapshot rows match what disk already put there and no-op.
 */
export function afterCacheHydration(hydrated: Promise<unknown>, capMs: number, ask: () => void): () => void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(cap);
    ask();
  };
  const cap = setTimeout(run, capMs);
  void hydrated.then(run, run);
  return () => {
    done = true;
    clearTimeout(cap);
  };
}

export type SyncReplicationStatus = {
  principalId: string | null;
  role: "host" | "follower";
  elected: boolean;
  /** The Web Lock is held right now (elected AND not yet stopped). */
  holdsLock: boolean;
  synced: boolean;
  selfId: string;
};

let running: { stop: () => void; status: () => SyncReplicationStatus } | null = null;

/** Stop this window's replication now, whatever role it held: channel closed,
 *  lock released, write-through restored. The account boundary calls this
 *  synchronously so no further message is sent or accepted for the old account. */
export function stopSyncReplication(): void {
  running?.stop();
}

function transportAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof BroadcastChannel !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!(navigator as any).locks?.request
  );
}

const SYNCLOG_META_PREFIX = syncLogScopeMetaKey("");

// A follower mounts no liveness overlay, so the host's replicated row is its
// only writer of the overlay facts: they land verbatim, a null included. The
// fact preserve list exists for base channels that ship null for facts they
// do not own, and applied here it kept a fact the host had already cleared.
const REPLICA_SESSIONS_OPTS = {
  preserveFields: SESSIONS_PRESERVE_FIELDS.filter((f) => !(INBOX_FACT_FIELDS as readonly string[]).includes(f)),
};

/** Wire `state`'s store to offer its writes through `tee`, or stop with null. */
export function setFollowerTee(state: any, tee: FollowerTee | null): void {
  if (tee) followerTees.set(state._setActionTee, tee);
  else followerTees.delete(state._setActionTee);
  state._setActionTee(tee);
}

const setActionTee = (tee: FollowerTee | null) => setFollowerTee(useInboxStore.getState(), tee);

/**
 * A refused write this window rolled back by hand: a sync() undo of a field
 * no lock protects, which the engine's refused-lock tee never sees. Offer it
 * to the host the same way, naming the value the server refused per row
 * (`before`, the collection as it stood before the rollback), so the host
 * releases the lock it mirrored on that value. A no-op unless this window
 * follows a host; a host's own rollback reaches IDB and its followers
 * through its write-through.
 */
export function offerRollbackToHost(actionName: string, key: string, field: string, before: Record<string, any>): void {
  const state = useInboxStore.getState() as any;
  const followerTee = followerTees.get(state._setActionTee);
  if (!followerTee) return;
  const after = state[key] ?? {};
  const patches: any[] = [];
  const refused: NonNullable<ActionTeeMeta["refused"]> = [];
  for (const id in before) {
    const row = after[id];
    const value = before[id]?.[field];
    if (!row || row[field] === value) continue;
    patches.push({ op: "replace", path: [key, id, field], value: row[field] });
    refused.push({ key: `${key}:${id}:${field}`, storeKey: key, recordId: id, field, ts: Date.now(), value, prior: row[field], hadPrior: true });
  }
  if (patches.length > 0) followerTee(actionName, patches, state, { refused });
}

/** `offerRows` for this window's store: see store hostOffer. */
export function offerRowsToHost(actionName: string, key: string, ids: readonly string[] | null): void {
  offerRows(useInboxStore.getState(), actionName, key, ids);
}

/**
 * Rows the server refused this window, which it has just dropped from a shared collection: the host drops its copies
 * too, from disk as well (REFUSED_KEYS), so no window draws them again. A no-op unless this window follows a host.
 */
export function offerRefusalToHost(key: RefusedKey, ids: readonly string[]): void {
  const state = useInboxStore.getState() as any;
  followerTees.get(state._setActionTee)?.("refusedRows", ids.map((id) => ({ op: "remove", path: [key, id] }) as any), state);
}
type RefusedKey = "codeChanges" | "sessions";
/** The shared collections whose rows a follower removes from the host's disk: a change on the server's refusal, a
 *  session on that (settleHeldSession) or on its own kill, whose exclude says the same. */
const REFUSED_KEYS: ReadonlySet<string> = new Set<RefusedKey>(["codeChanges", "sessions"]);

/**
 * The store as the host's runtime sees it: the engine plants a follower's
 * mirrored locks in _applyReplicatedFields, and a sibling's settle that came
 * before that mut (store/ackSettledLocks) is applied right after, so the
 * mirror is acked as on the window that sent it (replicatedFieldPolicy).
 */
export function withEarlySettles(state: any): any {
  if (!state || typeof state._applyReplicatedFields !== "function") return state;
  return new Proxy(state, {
    get(target, prop) {
      if (prop !== "_applyReplicatedFields") return target[prop];
      return (u: ReplicationUpdate) => {
        const out = target._applyReplicatedFields(u);
        const keys: string[] = [];
        for (const [id, fields] of Object.entries(u.fields ?? {})) {
          const unlocked = u.unlocked?.[id];
          for (const field of Object.keys(fields ?? {})) if (!unlocked?.includes(field)) keys.push(`${u.key}:${id}:${field}`);
        }
        if (keys.length > 0) useInboxStore.getState().settleEarlyMirrors(keys);
        return out;
      };
    },
  });
}

/**
 * The host runtime an elected window runs. A follower's edited fields land
 * through the engine (`_applyReplicatedFields`), under locks mirroring the
 * follower's until its write is echoed or acknowledged; its whole rows,
 * removals and readds land as its optimistic rows through applyUpdatesToStore.
 */
export function replicationHostFor(hostId: string, channel: ReplicationChannel, getState: () => any): ReplicationHost {
  return createReplicationHost({
    hostId,
    channel,
    getState: () => withEarlySettles(getState()),
    replicatedKeys: REPLICATED_STORE_KEYS,
    isCollectionKey: isReplicatedCollectionKey,
    applyUpdates: (updates) => applyUpdatesToStore(updates, { optimistic: true }),
    onPeerWrite: (updates) => getState()._notePeerWrite(updates, true),
  });
}

/**
 * The host's echo of this follower's own write. A lock records the host rows
 * that reached it while it held (its `seen`), and its acknowledgement lands
 * the newest of them (retireAckedLockInDraft). Rows the host sent before it
 * applied this window's write predate that write: they can carry this
 * window's own previous step (an undo just before a redo), and nothing sends
 * the row again at the acknowledged position, because the server's echo
 * changes nothing on a host that already holds the write. From the echo on,
 * the host holds the cell and tells this window anything newer, so what the
 * lock recorded before is forgotten.
 */
export function forgetSeenBeforeOwnEcho(updates: ReplicationUpdate[]): void {
  const keys: string[] = [];
  const rowPrefixes: string[] = [];
  for (const u of updates) {
    for (const [id, fields] of Object.entries(u.fields ?? {})) {
      for (const field of Object.keys(fields ?? {})) keys.push(`${u.key}:${id}:${field}`);
    }
    for (const row of u.upserts ?? []) if (row?._id != null) rowPrefixes.push(`${u.key}:${String(row._id)}:`);
  }
  if (keys.length > 0 || rowPrefixes.length > 0) useInboxStore.getState().forgetLockSeen(keys, rowPrefixes);
}

/**
 * The follower runtime. The host's rows land through applyUpdatesToStore,
 * authoritative for this window. Its `mutTee` is this window's action tee
 * while it follows: edited fields with their lock ids and stamps, whole rows,
 * readds, refusals and acknowledgements.
 */
export function replicationFollowerFor(selfId: string, channel: ReplicationChannel, onSynced: (synced: boolean) => void): ReplicationFollower {
  const store = () => useInboxStore.getState() as any;
  return createReplicationFollower({
    selfId,
    channel,
    replicatedKeys: REPLICATED_STORE_KEYS,
    isCollectionKey: isReplicatedCollectionKey,
    isMutRowKey,
    applyUpdates: (updates) => applyUpdatesToStore(updates),
    getState: () => useInboxStore.getState(),
    onOwnEcho: (updates) => {
      store()._noteOwnEcho(updates);
      forgetSeenBeforeOwnEcho(updates);
    },
    onPeerWrite: (updates) => store()._notePeerWrite(updates, false),
    onSynced,
  });
}

/**
 * A follower taking the host role, in order: it stops following, takes the
 * host role, drops the follower's action tee, and starts the host runtime.
 * Run inside the promoted window.
 */
// A window that takes the host role in place inherits the outbox a dead host
// left. It drains it at once, as a booting page does: the drain adopts those
// rows, so their locks protect the cells from the next push, and sends what
// is not held (engine F43). Without it the rows wait for the next trigger
// (online, visible, the 30 s interval), unprotected meanwhile.
function drainAsNewHost(): void {
  (useInboxStore.getState() as any)._drainOutbox?.();
}

export function promoteToHost(follower: ReplicationFollower | null, startHost: () => ReplicationHost): ReplicationHost {
  follower?.stop();
  setRole("host");
  setActionTee(null);
  return startHost();
}

/**
 * A sibling window's gesture, landed in this window. Follow state is
 * ephemeral window state, not a row: it never enters the draft, so it takes
 * its own path to the setter.
 */
export function applyBridgedGesture(msg: GestureMessage): void {
  if (msg.kind === "follow") {
    useInboxStore.getState().setFollowLeader(msg.leaderId, { fromBridge: true });
    return;
  }
  useInboxStore.getState().applyGestureBridge(msg);
}

// Land one batch of replicated updates through the store's own sync actions,
// so pending protection, merge policies, and the no-op bails all behave as if
// the rows came from a live query.
//
// `optimistic` marks a follower's mut applied on the host: the rows are a
// sibling window's local writes, not server truth, so a lock this window
// already holds on them (the gesture bridge's, planted a moment earlier for
// the same gesture) survives the merge. Without that the value echo of the
// mut itself retires the bridge lock, and any stale push in flight (a live
// window result, a crawl page) undoes the gesture on the host — the
// 2026-09-02 desktop resurrection. Only held locks are carried: a follower's
// row also ships every field it did NOT write, so a diff against this
// window's copy would lock stale values the server never echoes.
//
// Authoritative rows arriving on a follower release that window's SETTLED
// locks first (same bound as the host's heal, releaseSettledFieldLocks): a
// lock whose echo never comes — the write was superseded elsewhere — would
// otherwise re-assert the follower's stale value over every host row forever.
export function applyUpdatesToStore(updates: ReplicationUpdate[], opts?: { optimistic?: boolean }): void {
  // One replayed page is one logical change, but it writes a key at a time —
  // and every one of those writes used to visit every subscriber. Replicated
  // applies ride the same transaction as a feeder's, so the page costs one
  // visit (ct-49548).
  syncTransaction(() => applyUpdatesToStoreInner(updates, opts));
}

function applyUpdatesToStoreInner(updates: ReplicationUpdate[], opts?: { optimistic?: boolean }): void {
  const state = useInboxStore.getState();
  for (const u of updates) {
    if (u.hasValue) {
      if (u.value == null) continue;
      if (u.key === "sessionsProjection") {
        state.applyReplicatedProjection(u.value as any);
        continue;
      }

      // Twin keys: the persisted value has an in-memory Set companion the
      // ordinary sync path derives elsewhere — use their dedicated setters.
      if (u.key === "liveInboxIdList") {
        if (Array.isArray(u.value) && u.value.length > 0) state.setLiveInboxIds(u.value);
        continue;
      }
      if (u.key === "teamInboxIdSnapshot") {
        const snap = u.value as { team_id?: string | null; ids?: string[] };
        if (Array.isArray(snap.ids)) state.setTeamInboxIds(snap.ids, snap.team_id ?? null);
        continue;
      }
      // Keys with a SYNC_REGISTRY entry apply under their registered kind;
      // for the rest, derive the kind from the value's shape so a map or an
      // array is never mistaken for collection rows.
      state.syncTable(
        u.key,
        u.value,
        hasSyncRegistryEntry(u.key)
          ? undefined
          : {
              kind: Array.isArray(u.value)
                ? "list"
                : typeof u.value === "object"
                  ? "singleton"
                  : "scalar",
            },
      );
      if (u.key === "syncMeta") {
        // The host's scope cursors: rows through each position have already
        // arrived (the host tees in commit order, and it stamps the cursor
        // after the page's rows), so every lock acked at or below it retires
        // now — the follower's own log applier event. Those rows landed under
        // the locks, so each retired lock hands its row the value it hid.
        const meta = u.value as Record<string, { cursor?: number } | undefined>;
        for (const key in meta) {
          if (!key.startsWith(SYNCLOG_META_PREFIX)) continue;
          const cursor = meta[key]?.cursor;
          if (typeof cursor === "number") useInboxStore.getState().retireAckedPending(key.slice(SYNCLOG_META_PREFIX.length), cursor, { restore: true });
        }
      }
      continue;
    }
    if (u.upserts?.length) {
      if (opts?.optimistic) {
        if (u.readds?.length && (u.key === "sessions" || u.key === "conversations")) {
          // The delta merge below skips an excluded id, so a row the follower
          // put back after this window forgot it lands the way the gesture
          // bridge lands it: excludes lifted, row put, include lock held.
          const coll = u.key;
          const back = new Set(u.readds);
          const rows = u.upserts
            .filter((row: any) => back.has(String(row._id)))
            .map((row: any) => ({ id: String(row._id), [coll]: row }));
          useInboxStore.getState().applyGestureBridge({ kind: "unforget", rows, ts: u.ts ?? Date.now() });
        }
        const current = useInboxStore.getState();
        // Every lock this window holds on the sibling's rows, which the merge
        // below would read as a value echo and retire.
        const entries: Array<{ id: string; field: string; value: unknown; ts?: number; ack?: unknown }> = [];
        const pendingEntries = lockEntries(current);
        for (const row of u.upserts) {
          const prefix = `${u.key}:${String(row._id)}:`;
          for (const [k, entry] of pendingEntries) {
            if (!k.startsWith(prefix) || (entry as any)?.type !== "field") continue;
            entries.push({ id: String(row._id), field: k.slice(prefix.length), value: (entry as any).value, ts: (entry as any).ts, ack: (entry as any).ack });
          }
        }
        current.syncTable(u.key, u.upserts, { isDelta: true });
        if (entries.length) useInboxStore.getState().protectReplicatedWrite(u.key, entries);
      } else {
        state.releaseSettledFieldLocks(u.upserts.map((row: any) => String(row._id)));
        // The host's chip feed sends a pull request with only what a chip
        // draws when the host never cached the full row; over a full row this
        // window holds (its PR page open), it lands as the same overlay.
        const upserts = u.key === "pullRequests" ? overlayReplicatedPullRequests(u.upserts, (state as any).pullRequests, (state as any).pending) : u.upserts;
        state.syncTable(u.key, upserts, { isDelta: true, ...(u.key === "sessions" ? REPLICA_SESSIONS_OPTS : {}) });
      }
    }
    if (!u.removes?.length) continue;
    if (opts?.optimistic && REFUSED_KEYS.has(u.key)) noteEvictedRows(u.key, u.removes);
    state._applyReplicatedRemovals(u.key, u.removes);
  }
}

function setRole(role: "host" | "follower"): void {
  if (useInboxStore.getState().syncRole === role) return;
  useInboxStore.setState({ syncRole: role });
}

/**
 * Start replication for this window. Idempotent per window; `eligible` says
 * whether this window may be ELECTED host (it mounts the full shell and its
 * feeders). Ineligible windows (palette, people) are followers when a host
 * lives and solo hosts otherwise. `principalId` is the account the window
 * acts for; with none (signed out) there is nothing to replicate and the
 * window stays a self-sufficient host. Returns a stop for unmount/HMR.
 */
export function startSyncReplication(opts: {
  eligible: boolean;
  principalId: string | null;
  /** When this window's disk cache has landed; the boot's hydration by default. */
  hydrated?: Promise<unknown>;
}): () => void {
  if (running) return running.stop;
  if (!transportAvailable() || !opts.principalId) {
    // No transport (React Native, SSR, ancient browser) or no account: stay
    // host, changed nothing. Share pages and tests land here too.
    return () => {};
  }
  const lockName = replicationLockName(opts.principalId);

  const selfId =
    typeof crypto !== "undefined" && (crypto as any).randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const transport = replicationTransport(replicationChannelName(opts.principalId), selfId);
  const channel = transport.channel;

  let stopped = false;
  let elected = false;
  let follower: ReplicationFollower | null = null;
  let host: ReplicationHost | null = null;
  let soloTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseLock: (() => void) | null = null;
  let holdsLock = false;
  const lockAbort = new AbortController();

  // Until this window knows its role it persists only its per-window keys,
  // as a follower does. A window booting beside a living host would
  // otherwise write everything its feeders and the host's snapshot hand it
  // (fresh objects, so every row diffs as changed): on 2026-11-14 each new
  // desktop window rewrote the whole cache (100 to 220 MB a burst), and
  // outbox writes queued behind those bursts tripped the storage banner.
  // The shared keys skipped meanwhile are remembered; a window that ends up
  // host writes them once (a follower's host already has).
  let skippedBeforeRole: Set<string> | null = new Set();
  const followerWrite = (patches: any[], state: any) => {
    const local = followerPersistencePatches(patches);
    if (local.length) return writePatchesToIDB(local, state);
  };
  const bootWrite = (patches: any[], state: any) => {
    for (const patch of patches) skippedBeforeRole?.add(String(patch.path[0]));
    return followerWrite(patches, state);
  };
  // Host from here on: persist what was skipped while the role was open. Each
  // key goes as a whole-collection replace, so the write diffs against what is
  // on disk and puts only the rows that differ.
  const persistSkipped = () => {
    const keys = skippedBeforeRole;
    skippedBeforeRole = null;
    if (!keys?.size) return;
    const state = useInboxStore.getState() as any;
    writePatchesToIDB([...keys].map((key) => ({ op: "replace", path: [key], value: state[key] })) as any, state);
  };

  const armSoloFallback = () => {
    if (soloTimer) clearTimeout(soloTimer);
    soloTimer = setTimeout(() => {
      if (!stopped && !elected && !follower?.synced()) {
        // No living host answered — behave as our own (feeders on, own
        // write-through, no mut tee). The follower runtime stays up: a later
        // snapshot demotes us again.
        const internals = useInboxStore.getState() as any;
        setActionTee(null);
        internals._setIDBWrite(withLiveShadow(writePatchesToIDB));
        persistSkipped();
        setRole("host");
        drainAsNewHost();
      }
    }, SOLO_FALLBACK_MS);
  };

  let cancelFollowerStart: (() => void) | null = null;
  const startFollower = () => {
    // Read-only for the shared slice from this moment, whatever comes next.
    (useInboxStore.getState() as any)._setIDBWrite(withLiveShadow(bootWrite));
    cancelFollowerStart = afterCacheHydration(opts.hydrated ?? whenCacheHydrated(), SOLO_FALLBACK_MS, () => {
      cancelFollowerStart = null;
      if (!stopped && !elected) followHost();
    });
  };

  const followHost = () => {
    follower = replicationFollowerFor(selfId, channel, (synced) => {
      if (stopped || elected) return;
      if (synced) {
        if (soloTimer) clearTimeout(soloTimer);
        setRole("follower");
        // The host persists the shared slice; nothing skipped is owed.
        skippedBeforeRole = null;
        (useInboxStore.getState() as any)._setIDBWrite(withLiveShadow(followerWrite));
        if (follower) setActionTee(follower.mutTee);
      } else {
        armSoloFallback();
      }
    });
    armSoloFallback();
  };

  const becomeElectedHost = () => {
    if (stopped) return;
    elected = true;
    cancelFollowerStart?.();
    if (soloTimer) clearTimeout(soloTimer);
    host = promoteToHost(follower, () => replicationHostFor(selfId, channel, () => useInboxStore.getState()));
    follower = null;
    const internals = useInboxStore.getState() as any;
    // The write-through tee: persist first, then broadcast the same patches.
    internals._setIDBWrite(withLiveShadow((patches: any[], state: any, meta?: Parameters<ReplicationHost["tee"]>[2]) => {
      const persisted = writePatchesToIDB(patches, state);
      host?.tee(patches, state, meta);
      return persisted;
    }));
    // Straight to disk, not through the tee: followers already have the data.
    persistSkipped();
    drainAsNewHost();
  };

  startFollower();

  if (opts.eligible) {
    (navigator as any).locks
      .request(
        lockName,
        { mode: "exclusive", signal: lockAbort.signal },
        () => {
          // A grant that lands after stop() (the abort raced it: React's dev
          // double mount stops and restarts within one tick) must not be
          // held — returning releases it at once. Holding it here left a dead
          // instance as the origin's permanent lock holder, so every later
          // window fell back to solo host and never replicated.
          if (stopped) return;
          // Hold the lock until stop(). The holder promise is created BEFORE
          // any host work runs and never rejects: a throw inside the promise
          // executor would settle it and release the lock while this window
          // still believed it was host — two "elected" hosts on one origin.
          const held = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          holdsLock = true;
          try {
            becomeElectedHost();
          } catch (error) {
            console.error("[replication] failed to become host", error);
          }
          return held;
        },
      )
      .catch(() => {
        /* aborted on stop — never an error path */
      });
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelFollowerStart?.();
    if (soloTimer) clearTimeout(soloTimer);
    follower?.stop();
    host?.stop();
    lockAbort.abort();
    releaseLock?.();
    holdsLock = false;
    transport.close();
    const internals = useInboxStore.getState() as any;
    setActionTee(null);
    // Whatever role we were in, leave the window as a self-sufficient host
    // (today's behavior): write-through restored, feeders gate open.
    internals._setIDBWrite(withLiveShadow(writePatchesToIDB));
    setRole("host");
    running = null;
  };

  running = {
    stop,
    status: () => ({
      principalId: opts.principalId,
      role: useInboxStore.getState().syncRole,
      elected,
      holdsLock,
      synced: follower?.synced() ?? false,
      selfId,
    }),
  };
  if (typeof window !== "undefined") {
    (window as any).__syncReplication = running.status;
  }
  return stop;
}
