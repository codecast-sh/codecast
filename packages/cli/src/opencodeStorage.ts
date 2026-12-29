// OpenCode's transcript store. Current opencode (v1.2.0+; verified on v1.18.3)
// keeps everything in a single SQLite database at ~/.local/share/opencode/opencode.db
// (WAL mode), NOT the legacy storage/ JSON tree older builds used. The relevant
// tables:
//
//   session(id, project_id, directory, title, version, time_created, time_updated, …)
//   message(id, session_id, time_created, time_updated, data)   -- data = message JSON
//   part(id, message_id, session_id, time_created, time_updated, data)  -- data = part JSON
//
// OpenCode 2.x writes session_v2 / session_message / session_part instead and
// imports the three tables above once. opencodeStorageQuery.ts tells the two apart by
// the tables a file has, and opencodeStorageQuery.ts reads either; this file never
// queries a session table itself.
//
// message.data / part.data hold the exact JSON opencode used to write to msg_*.json /
// prt_*.json (minus the id, which is the row's primary key). So this module reads the
// DB and re-assembles a session into the same shape `opencode export <id>` emits —
// { info, messages: [{ info, parts }] } — which parseOpencodeSessionFile consumes.
// The daemon reads read-only; opencode owns the file. Modeled on cursorWatcher.ts
// (bun:sqlite, readonly open, poll + watermark, per-poll open/close, circuit breaker).
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import {
  type TranscriptDirEvent,
  type TranscriptDirWatcherEvents,
  type DirEventWatcher,
} from "./transcriptDirWatcher.js";
import { getPosition, setPosition } from "./positionTracker.js";
import { OPENCODE_SESSION_ID_RE } from "./resumeCommand.js";
import { AGENT_CLIENTS } from "@codecast/shared/contracts";
import { rebindingStore } from "./cachedJsonStore.js";
import { codecastPath } from "./codecastDir.js";
import { listOpencodeSessionIds, opencodeSessionDirectory, opencodeSessionSource, OpencodeStoreUnreadableError, openOpencodeDb, opencodeStoreKind, queryOpencodeDelta, readOpencodeSession, warnUnreadableOpencodeStore, type OpencodeDelta } from "./opencodeStorageQuery.js";

export type { OpencodeDelta };
export { queryOpencodeDelta };

// Last-seen store mtime, keyed by the real db path. Survives a daemon restart
// so an unchanged multi-gigabyte file is never opened just to rediscover that
// nothing moved — that open is what pinned the loop for 7-23s on every boot
// today (poll@opencodeStorage.ts, 2026-09-15). Pruned when the db is gone.
// The file name carries the reader's generation. The reader that only knew the 1.x tables saved the mtime of a file
// it had polled, so on an upgraded machine the 2.x tables would look unchanged and never be opened until OpenCode
// wrote again. A new name makes each file get opened once more, and the saved watermark (positionTracker) still
// decides which sessions that open sends, so no session is sent again for it.
const pollMtimes = rebindingStore<number>(() => codecastPath("opencode-poll-mtimes-v2.json"), {
  keepOnLoadAsync: (dbPath) => fs.promises.access(dbPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
  ),
});

function machineOpencodeDbPath(): string {
  const root = AGENT_CLIENTS.opencode.transcriptRoots[0];
  return root.startsWith("~/") ? path.join(process.env.HOME || "", root.slice(2)) : root;
}

// The OpenCode profile stores this daemon watches: db path -> profile id. Empty on
// a machine with no profiles, which is then the only case there is: every answer
// below is the machine store's, with no extra read. A profile's own session store
// is registered by opencodeProfileStores.ts (loaded only once a profile exists).
const profileStores = new Map<string, string>();
// The stores whose last poll found neither generation's tables, by db path. Lives on the main thread and is set and
// cleared from each watcher's own poll answer, so a heartbeat reads it with no I/O and never waits on the store.
const unreadableStores = new Set<string>();

/** The heartbeat's word on OpenCode stores: true while any watched store (the machine's or a profile's) cannot be read. */
export function opencodeBeatFields(): { opencode_store_unreadable: boolean } {
  return { opencode_store_unreadable: unreadableStores.size > 0 };
}

// Which store a session was seen in, so a read of that session asks its own store.
// Only a profile store's sessions are kept (the machine store is the fallback).
const sessionStores = new Map<string, string>();
const MAX_SESSION_STORES = 20_000;

/** Who runs a profile store's watcher: the daemon, which wires it to its sync pass. Without one (any other
 *  process that collects the profile inventory) no profile store is watched. */
export type OpencodeStoreHost = { register(watcher: OpencodeStorageWatcher): void | (() => void); log(line: string): void };
let storeHost: OpencodeStoreHost | null = null;
// The profile ids the inventory last found. A host that arrives after that collection (the daemon's first
// heartbeat collects before its watchers are wired) starts them now, not at the next collection.
let knownProfileIds: string[] = [];
export function rememberOpencodeProfileIds(ids: string[]): void { knownProfileIds = ids; }
export function setOpencodeStoreHost(host: OpencodeStoreHost | null): void {
  storeHost = host;
  if (!host || knownProfileIds.length === 0) return;
  void import("./opencodeProfileStores.js")
    .then((stores) => stores.reconcileOpencodeProfileStores(knownProfileIds, host))
    .catch(() => {}); // a watcher that cannot start is logged by id there
}
export function opencodeStoreHost(): OpencodeStoreHost | null { return storeHost; }

/** Make `dbPath` a profile's session store. */
export function registerOpencodeStore(dbPath: string, profileId: string): void {
  profileStores.set(dbPath, profileId);
}

// Sessions that lived in a profile's store when the profile was removed from this machine (session id -> profile id).
// Without it the holder is gone with the store, a session whose server row names no profile looks like the machine's
// own, and a resume rebuilds it into the machine's store on the machine's login. Persisted beside the poll mtimes (it
// must outlive a daemon restart), capped, and emptied of a session the moment a store holds it again.
const removedProfileSessions = rebindingStore<string>(() => codecastPath("opencode-removed-profile-sessions.json"));
const MAX_REMOVED_PROFILE_SESSIONS = 2_000;
// `cast opencode profile remove` runs in a terminal and writes this file from another process, so a read that may be the
// running daemon's looks at the file's mtime first (one stat) and picks up what it holds.
function removedProfileSessionsNow() {
  const store = removedProfileSessions();
  store.reloadIfChanged();
  return store;
}

/** The profile a session lived in before the profile was removed from this machine, or null. */
export function removedOpencodeProfileOfSession(sessionId: string): string | null {
  return removedProfileSessionsNow().get(sessionId) ?? null;
}

/** Put sessions on the removed list (oldest first, so the newest stay), then drop the oldest past the cap, once. */
export function rememberRemovedProfileSessions(sessionIds: string[], profileId: string): void {
  const gone = removedProfileSessionsNow();
  for (const sessionId of sessionIds) {
    gone.delete(sessionId); // re-insert: the oldest entry is the first to go
    gone.set(sessionId, profileId);
  }
  const ids = Object.keys(gone.getAll());
  for (const old of ids.slice(0, Math.max(0, ids.length - MAX_REMOVED_PROFILE_SESSIONS))) gone.delete(old);
}

/** The newest session ids a profile's store file holds (at most the removed list's cap), oldest first, read-only the way
 *  every OpenCode store is. null when the file is there but cannot be read; [] when there is none. */
export function opencodeStoreSessionIds(dbPath: string): string[] | null {
  if (!fs.existsSync(dbPath)) return [];
  const db = openDb(dbPath);
  if (!db) return null;
  try {
    return listOpencodeSessionIds(db, MAX_REMOVED_PROFILE_SESSIONS).reverse();
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Forget a profile's store and every session remembered in it. `removed`: the profile is gone from this machine (not
 *  a daemon shutting down or a watcher that failed to start), so its sessions are kept in the removed list. */
export function unregisterOpencodeStore(dbPath: string, removed = false): void {
  const profileId = profileStores.get(dbPath);
  if (!profileStores.delete(dbPath)) return;
  const ids: string[] = [];
  for (const [sessionId, store] of sessionStores) {
    if (store !== dbPath) continue;
    sessionStores.delete(sessionId);
    ids.push(sessionId);
  }
  if (removed && profileId !== undefined) rememberRemovedProfileSessions(ids, profileId);
}

/** Remember that a session lives in a registered profile store. Anything else is ignored. */
export function rememberOpencodeStore(sessionId: string, dbPath: string): void {
  if (!profileStores.has(dbPath)) return;
  if (removedProfileSessions().has(sessionId)) removedProfileSessions().delete(sessionId); // a restored profile holds it again
  sessionStores.delete(sessionId); // re-insert: the oldest entry is the first to go
  sessionStores.set(sessionId, dbPath);
  if (sessionStores.size > MAX_SESSION_STORES) sessionStores.delete(sessionStores.keys().next().value as string);
}

/** The profile stores being watched, as [db path, profile id]. */
export function registeredOpencodeStores(): [string, string][] {
  return [...profileStores];
}

/** Absolute path to the store that holds a session: the profile store it was seen
 *  in, else opencode's machine store (from the registry descriptor). With no
 *  session id it is the machine store. */
export function opencodeDbPath(sessionId?: string): string {
  const own = sessionId ? sessionStores.get(sessionId) : undefined;
  return own !== undefined && profileStores.has(own) ? own : machineOpencodeDbPath();
}

/** The profile a session's store belongs to, or null for the machine store. A pass that heard the session from a
 *  store names it in `dbPath`; a read with no event asks where the session was last seen. */
export function opencodeStoreProfileId(sessionId: string, dbPath?: string): string | null {
  return profileStores.get(dbPath ?? opencodeDbPath(sessionId)) ?? null;
}

/** Key of a session's synced count: the same id in two stores (a profile seeded with a copy of the machine store)
 *  keeps a count per store. */
export function opencodeCountKey(dbPath: string, sessionId: string): string {
  return `${dbPath}\0${sessionId}`;
}

// A synced count says how many messages of a list went out, and nothing else. The list it counts can change under it:
// the 2.x import drops what the transcript does not show, a session read from both table sets gains the messages typed
// in the other version, and OpenCode's own undo shortens it. So the pass also remembers WHICH messages the count
// covers, the newest few by uuid, and the position of the newest one. A fork also keeps the last message it was seeded
// with: its copied history is already in the conversation under the parent's ids, and OpenCode gave the fork's copies
// ids of their own, so a fork that starts over from nothing sends that history again under ids the conversation has
// no row for. That message is a floor the count never goes below, however many messages came after it.
const COVER_TAIL = 32;
const covers = new Map<string, { uuids: string[]; index: number; floor?: string }>();

/** Record that `count` messages of this list went out, and return `count`. A count past the list is a fork's baseline
 *  (one past its copied history, so the boundary message is not sent again): that history covers the whole list, and
 *  its last message becomes the fork's floor, which every later record of this key keeps. */
export function opencodeCountCovers(countKey: string, messages: readonly { uuid?: string }[], count: number): number {
  const end = Math.min(count, messages.length);
  const floor = count > messages.length ? messages[messages.length - 1]?.uuid : covers.get(countKey)?.floor;
  const uuids = messages.slice(Math.max(0, end - COVER_TAIL), end).flatMap((message) => (message.uuid ? [message.uuid] : []));
  if (uuids.length === 0 || messages[end - 1]?.uuid !== uuids[uuids.length - 1]) {
    if (floor === undefined) covers.delete(countKey);
    else covers.set(countKey, { uuids: [], index: -1, floor });
  } else covers.set(countKey, { uuids, index: end - 1, ...(floor !== undefined ? { floor } : {}) });
  return count;
}

/** The count to use for this read of the list. While the newest message the count covers is still where it was, the
 *  count stands: the common case, and all a session never read before (or read before a restart, which forgets
 *  both) has to check. When it moved or went, continue after the newest covered message the list still holds, with
 *  the same distance between count and message as before, and never before a fork's floor. Nothing of it left: a
 *  fork goes on after its floor, any other session starts over with 0, the whole session again, which uuid upserts
 *  make safe. Messages that only the old list held stay where they were synced and are never sent again. */
export function opencodeCountFor(countKey: string, messages: readonly { uuid?: string }[], count: number): number {
  const known = covers.get(countKey);
  if (!known || count === 0 || known.uuids.length === 0 || messages[known.index]?.uuid === known.uuids[known.uuids.length - 1]) return count;
  const at = new Map(messages.flatMap((message, index) => (message.uuid ? [[message.uuid, index] as const] : [])));
  const floorAt = known.floor === undefined ? undefined : at.get(known.floor);
  const floor = floorAt === undefined ? 0 : floorAt + 2;
  for (let i = known.uuids.length - 1; i >= 0; i--) {
    const found = at.get(known.uuids[i]);
    if (found !== undefined) return Math.max(found + 1 + (count - known.index - 1), floor);
  }
  if (floor === 0) covers.delete(countKey);
  return floor;
}

/** True when a started launch ran under the profile whose store `storeProfile` names (null: the machine's own
 *  OpenCode). A launch carries no profile field unless it ran under one, so absent means the machine. A watcher
 *  binds a fresh session to a started launch by cwd, and only to a launch of its own store's profile: a profile
 *  pane and a machine pane in one cwd never swap conversations. */
export function launchedInOpencodeStore(launch: { opencodeProfile?: string }, storeProfile: string | null): boolean {
  return (launch.opencodeProfile ?? null) === storeProfile;
}

const openDb = openOpencodeDb;

/** What one store says about a session: "unknown" when it cannot say (the file will not open, has neither set of
 *  session tables or fails a query), which is not "absent". A missing file has no sessions. */
function dbSessionState(dbPath: string, sessionId: string): SessionLookup {
  if (!fs.existsSync(dbPath)) return "absent";
  const db = openDb(dbPath);
  if (!db) return "unknown";
  try {
    const kind = opencodeStoreKind(db);
    if (kind === "neither") {
      warnUnreadableOpencodeStore(dbPath);
      return "unknown";
    }
    return opencodeSessionSource(db, sessionId, kind) !== null ? "present" : "absent";
  } catch {
    return "unknown";
  } finally {
    db.close();
  }
}

/** present: a store holds the session. absent: every store was read and none does. unknown: a store could not be read,
 *  so the session may be there. */
export type SessionLookup = "present" | "absent" | "unknown";

// Sessions the last look found in no store, with the stores' mtimes at that look: the same miss asked again while
// no store moved answers without opening every profile db.
const missedSessions = new Map<string, string>();
const MAX_MISSED_SESSIONS = 1_000;

function storesSignature(stores: string[]): string {
  const parts: string[] = [];
  for (const store of stores) {
    for (const file of [store, store + "-wal"]) {
      try { parts.push(`${file}:${fs.statSync(file).mtimeMs}`); } catch { parts.push(`${file}:-`); }
    }
  }
  return parts.join("|");
}

/** The three-way answer behind sessionExistsInOpencodeDb. Without a `dbPath` it looks in the session's own store, then
 *  the machine store, then each profile store (a profile's sessions are found before their watcher has reported them),
 *  and remembers a profile store that has it. A caller that deletes, rebuilds or relaunches on a "no" asks this one and
 *  acts on "absent" alone. */
export function opencodeSessionLookup(sessionId: string, dbPath?: string): SessionLookup {
  if (dbPath !== undefined) return dbSessionState(dbPath, sessionId);
  const own = opencodeDbPath(sessionId);
  const ownState = dbSessionState(own, sessionId);
  if (ownState === "present") return "present";
  if (profileStores.size === 0) return ownState;
  const signature = storesSignature([own, ...[...profileStores.keys()].filter((store) => store !== own)]);
  if (missedSessions.get(sessionId) === signature) return "absent";
  let unknown = ownState === "unknown";
  for (const [store] of profileStores) {
    if (store === own) continue;
    const state = dbSessionState(store, sessionId);
    if (state === "unknown") unknown = true;
    if (state !== "present") continue;
    rememberOpencodeStore(sessionId, store);
    return "present";
  }
  if (unknown) return "unknown";
  missedSessions.delete(sessionId);
  missedSessions.set(sessionId, signature);
  if (missedSessions.size > MAX_MISSED_SESSIONS) missedSessions.delete(missedSessions.keys().next().value as string);
  return "absent";
}

/** True when a session exists in the opencode DB — the existence check
 *  findSessionFile uses to claim a `ses_*` id as opencode's. A store that cannot be read
 *  does not claim it. */
export function sessionExistsInOpencodeDb(sessionId: string, dbPath?: string): boolean {
  return opencodeSessionLookup(sessionId, dbPath) === "present";
}

/** True only when every store was read and none holds the session: the answer for a caller that rebuilds or
 *  relaunches a session that is gone. A store that cannot be read is not "gone". */
export function sessionMissingFromOpencodeDb(sessionId: string, dbPath?: string): boolean {
  return opencodeSessionLookup(sessionId, dbPath) === "absent";
}

/** The cwd an opencode session ran in — used to bind a freshly launched session to
 *  its pending started-tmux conversation (matchStartedConversation's cwd fallback).
 *  The DB's session.directory is the authoritative, NOT-NULL cwd. */
export function resolveOpencodeSessionCwd(sessionId: string, dbPath: string = opencodeDbPath(sessionId)): string | undefined {
  const db = openDb(dbPath);
  if (!db) return undefined;
  try {
    return opencodeSessionDirectory(db, sessionId) ?? undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Assemble a whole opencode session from the DB into the `opencode export` JSON
 * shape ({ info, messages: [{ info, parts }] }) as a string, or null if the session
 * has no readable messages. This is the read boundary parseTranscriptFor("opencode",
 * …) consumes: the SQL rows are stitched here, the parser stays a pure
 * string→ParsedMessage[] function. The row id (primary key) is injected back into
 * each message/part object, since opencode stores it as the column, not inside `data`.
 */
export function assembleOpencodeSession(sessionId: string, dbPath: string = opencodeDbPath(sessionId)): string | null {
  const db = openDb(dbPath);
  if (!db) return null;
  try {
    return readOpencodeSession(db, sessionId, { dbPath })?.content ?? null;
  } catch (error) {
    if (error instanceof OpencodeStoreUnreadableError) warnUnreadableOpencodeStore(dbPath);
    return null;
  } finally {
    db.close();
  }
}

export declare interface OpencodeStorageWatcher {
  on<K extends keyof TranscriptDirWatcherEvents>(event: K, listener: TranscriptDirWatcherEvents[K]): this;
  emit<K extends keyof TranscriptDirWatcherEvents>(event: K, ...args: Parameters<TranscriptDirWatcherEvents[K]>): boolean;
}

/**
 * Polls the opencode SQLite store and emits one `session` event per session whose
 * message/part/session rows advanced past a `time_updated` watermark — a single
 * global max across the three tables, because session.time_updated alone is
 * insufficient (a message can be written after its session row updates, verified on
 * real rows). Cheap when idle: a stat of the db + -wal file gates the query, so an
 * unchanged store costs only two stats — and that mtime is persisted, so a
 * daemon restart of an unchanged store is also two stats, not a cold open of
 * a multi-gigabyte file. When the store HAS moved, the SQL runs on a worker
 * thread (the mmap under swap pinned the daemon loop for 7-23s; see
 * queryOpencodeDelta). Structurally mirrors cursorWatcher (readonly open,
 * poll interval, per-poll open/close, in-flight skip, error circuit-breaker).
 *
 * The watermark PERSISTS across daemon restarts via positionTracker (getPosition/
 * setPosition, keyed by the db path — a real file, so the store's dead-key prune
 * keeps it). This closes the catch-up gap a silent first-poll prime would leave: a
 * session that runs start-to-finish while the daemon is down advances the DB past
 * the persisted watermark, so the next daemon start emits it and it syncs. The
 * first-EVER run (no persisted watermark → 0) emits every existing session once, a
 * one-time backfill that matches TranscriptDirWatcher/cursorWatcher's first-sight
 * behavior; the persisted watermark then makes every subsequent restart cost only
 * the delta (sessions changed since we last ran) rather than re-emitting the whole
 * DB — the concern the aggregated single-file store would otherwise raise, since
 * re-emitting an already-synced session, while a downstream no-op (addMessages
 * upserts by uuid → indexed read, zero writes), is still O(total history) per
 * restart when every session lives in one DB.
 *
 * `filePath` on the event is set to the session id so the daemon's registration seam
 * debounces per session (its InvalidateSync map keys on filePath); processOpencode-
 * Session reads only event.sessionId and re-assembles the whole session each pass, so
 * a session missed at the exact watermark ms self-heals on its next write.
 */
export class OpencodeStorageWatcher extends EventEmitter implements DirEventWatcher {
  private pollTimer: NodeJS.Timeout | null = null;
  private dbPath: string;
  private pollMs: number;
  private watermark = 0;
  private lastMtime = 0;
  private errorCount = 0;
  private pollInFlight = false;
  private stopped = false;
  private worker: Worker | null = null;
  private workerSeq = 0;
  private readonly injectedQuery?: (dbPath: string, watermark: number) => OpencodeDelta | Promise<OpencodeDelta>;
  private static readonly ERROR_SUPPRESS_THRESHOLD = 3;

  constructor(
    dbPath: string = opencodeDbPath(),
    pollMs = 2000,
    opts?: { queryDelta?: (dbPath: string, watermark: number) => OpencodeDelta | Promise<OpencodeDelta> },
  ) {
    super();
    this.dbPath = dbPath;
    this.pollMs = pollMs;
    this.injectedQuery = opts?.queryDelta;
  }

  start(): void {
    if (this.pollTimer) return;
    this.stopped = false;
    // Resume from where the previous daemon left off. 0 on the first-ever run, which
    // makes the first poll emit every existing session (`time_updated > 0`) — the
    // one-time backfill; thereafter this is the last persisted high-water mark.
    this.watermark = getPosition(this.dbPath);
    // Last-seen mtime from a previous run of THIS db. Matching the live mtime
    // means nothing moved while we were down, so the first poll is two stats
    // and does not open the file.
    this.lastMtime = pollMtimes().get(this.dbPath) || 0;
    this.emit("ready");
    this.pollTimer = setInterval(() => { void this.poll(); }, this.pollMs);
    setImmediate(() => { void this.poll(); });
  }

  stop(): void {
    this.stopped = true;
    unreadableStores.delete(this.dbPath);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.worker?.terminate();
    this.worker = null;
  }

  /** Max mtime across the db and its -wal sidecar; 0 if the db is absent. WAL writes
   *  land in -wal before a checkpoint, so both must be checked. */
  private storeMtime(): number {
    let m = 0;
    for (const p of [this.dbPath, this.dbPath + "-wal"]) {
      try { m = Math.max(m, fs.statSync(p).mtimeMs); } catch {}
    }
    return m;
  }

  // A poll still running when the next tick fires is skipped, so a slow disk
  // makes polls sparser instead of stacking them on the daemon loop.
  private async poll(): Promise<void> {
    if (this.pollInFlight) return;
    const mtime = this.storeMtime();
    if (mtime === 0) { unreadableStores.delete(this.dbPath); return; } // no db yet, or no longer
    if (this.lastMtime !== 0 && mtime === this.lastMtime) return;
    this.pollInFlight = true;
    this.lastMtime = mtime;
    try {
      const { globalMax, sessionIds, unreadable } = await this.queryDelta(this.watermark);
      // A watcher stopped while its query ran (its profile was removed) emits nothing and keeps no new position.
      if (this.stopped) return;
      // Neither generation's tables: not an empty store. Said once, nothing is advanced, and the next write to the
      // file (an upgrade that creates the tables is one) looks again.
      if (unreadable) {
        unreadableStores.add(this.dbPath);
        warnUnreadableOpencodeStore(this.dbPath);
        return;
      }
      unreadableStores.delete(this.dbPath);
      // Absorb any wal touch our own open caused so the next tick does not
      // treat it as a real write and query again.
      this.lastMtime = this.storeMtime() || mtime;
      pollMtimes().set(this.dbPath, this.lastMtime);
      if (globalMax <= this.watermark) return;

      this.watermark = globalMax;
      setPosition(this.dbPath, globalMax); // survive a restart at this high-water mark
      this.errorCount = 0;
      for (const sid of sessionIds) {
        // The `id` column is externally writable — any process can INSERT a session
        // row. A `startsWith("ses_")` check let `ses_; curl x|sh #` through, and that
        // string would become the convex session_id and later an unescaped resume
        // command. Enforce opencode's real id shape (`ses_<base62>`); skip anything
        // else rather than emit it.
        if (typeof sid !== "string") continue;
        if (!OPENCODE_SESSION_ID_RE.test(sid)) {
          console.warn(`[SECURITY] skipping opencode session with a malformed id: ${sid.slice(0, 40)}`);
          continue;
        }
        this.emitSession(sid);
      }
    } catch (err) {
      this.errorCount++;
      if (this.errorCount <= OpencodeStorageWatcher.ERROR_SUPPRESS_THRESHOLD) {
        const suffix = this.errorCount === OpencodeStorageWatcher.ERROR_SUPPRESS_THRESHOLD ? " (suppressing further errors)" : "";
        this.emit("error", new Error(`opencode DB poll failed: ${err instanceof Error ? err.message : String(err)}${suffix}`));
      }
      // Leave lastMtime un-persisted on failure so the next tick retries.
      this.lastMtime = 0;
    } finally {
      this.pollInFlight = false;
    }
  }

  private queryDelta(watermark: number): Promise<OpencodeDelta> {
    if (this.injectedQuery) return Promise.resolve(this.injectedQuery(this.dbPath, watermark));
    return this.queryDeltaInWorker(watermark);
  }

  private queryDeltaInWorker(watermark: number): Promise<OpencodeDelta> {
    const worker = this.ensureWorker();
    const id = ++this.workerSeq;
    return new Promise((resolve, reject) => {
      const onMessage = (event: MessageEvent) => {
        const msg = event.data;
        if (!msg || msg.id !== id) return;
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        if (msg.ok) resolve({ globalMax: msg.globalMax, sessionIds: msg.sessionIds, ...(msg.unreadable ? { unreadable: true as const } : {}) });
        else reject(new Error(msg.error || "opencode poll worker failed"));
      };
      const onError = (err: ErrorEvent) => {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        this.worker = null;
        reject(err.error instanceof Error ? err.error : new Error(String(err.message)));
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.postMessage({ id, dbPath: this.dbPath, watermark });
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    // The built name: a compiled binary holds the worker only as `.js` (see
    // WORKER_ENTRIES in scripts/build-with-native.ts), and source resolves it too.
    this.worker = new Worker(new URL("./opencodeStorage.worker.js", import.meta.url).href);
    return this.worker;
  }

  private emitSession(sessionId: string): void {
    // The event names the store it came from: a pass reads that store, whatever a session id was last seen in.
    const event: TranscriptDirEvent = { sessionId, filePath: sessionId, eventType: "change", store: this.dbPath };
    this.emit("session", event);
  }
}
