import { importLegacyQueuedMessages, queuedMessagesFromPending, applyPendingMessageWrite, pendingMessageWrites, pendingMessagesFromRecords, retireStalePendingRecords, type PendingMessages } from "./pendingMessageJournal";
import { clearPendingMessageJournal, readPendingMessageJournal, writePendingMessageJournal } from "./pendingMessageJournal";
import Dexie from "dexie";
import { captureException } from "@sentry/react";
import type { Patch } from "mutative";
import {
  COLLECTION_INDEXES,
  COLLECTION_STORE_KEYS,
  META_STORE_KEYS,
  collectionRowValidator,
  collectionRowHydrator,
  isPersistedClientStoreKey,
} from "./clientSyncRegistry";
import { createCoalescedWriter, deleteAllowed, diffCollection, diffPatchedRows, durableDeletes, hasSnapshotDrops, patchedIds } from "./idbCollectionDiff";
import { partitionSessionRetention, COLLECTION_RETENTION, expireExcludeTombstones, persistedMessageTail } from "./cacheRetention";
import { OUTBOX_STAMP_STORE, overlayHeldLocks, pendingForStructuredClone, type OutboxEnqueueOptions } from "@platform/engine"; // overlayHeldLocks: a loaded row shows the value of the field lock held on it (engine F31)
import { putStampedOutboxRow, rewriteOutboxRow } from "./outboxStampedPut";
import { authPrincipal } from "../lib/authPrincipal";
import { DOCS_SHOTS } from "../lib/docsShots/flag";
import { recordCacheEvent } from "./cacheEvents";
import { createCacheOwnership } from "./cacheOwnership";
import { salvageV2Outboxes } from "./idbV2Salvage";
import { connectLivenessLane, flushLivenessWrites, holdLiveMeta, holdLivenessRows, holdLivenessSyncMeta, resetLivenessLane } from "./idbLivenessLane";
import { persistableFromThisTab } from "./agentTabArrangement";
export { flushLivenessWrites, LIVENESS_FLUSH_MS } from "./idbLivenessLane";

export type OutboxEntry = {
  id: string;
  action: string;
  args: any;
  patches: any;
  result: any;
  ts: number;
  // Failed boot replays so far; entries are given up on at
  // MAX_OUTBOX_BOOT_ATTEMPTS (see mutativeMiddleware).
  attempts?: number;
  operationSchemaVersion?: number;
  // Repeated-write actions keep at most one row per key (see
  // OUTBOX_COALESCE_KEYS in mutativeMiddleware).
  coalesceKey?: string;
};

// Docs shots (lib/docsShots) render a fixture world and keep nothing.
export const PERSISTENCE_AVAILABLE = typeof window !== "undefined" && !DOCS_SHOTS;

// The on-disk schema is DERIVED from the client sync registry: every persisted
// collection becomes a table keyed by its registered `indexes` (default "_id"),
// beside the three system tables below. Registering a collection IS the schema
// change; the only hand step left is bumping CACHE_SCHEMA_VERSION so IndexedDB
// runs the upgrade (a test pins CACHE_SCHEMA_SIGNATURE to the derived schema,
// so a schema change without a bump fails at test time, not at a user's boot).
//
// One version declaration is enough for every installed DB: Dexie diffs the
// declared schema against what is actually on disk (adds tables and indexes,
// drops removed tables) rather than replaying a version ladder — so the old
// twelve-step ladder that restated the whole schema per step is gone.
export const CACHE_SCHEMA_VERSION = 135;
export const CACHE_SCHEMA_SIGNATURE =
  "accountPool:_id|agentChains:_id, name|agentDefinitions:_id, name|agentTaskRuns:_id, task_id|agentTasks:_id|anchorSpaces:_id|anchors:_id|artifacts:_id|bucketAssignments:_id|buckets:_id|callDetails:_id|callList:_id|capabilityBindings:_id|capabilityState:_id|changeEditions:_id, team_id, repository, scope, date|changeLive:_id, team_id, repository, surface|changeStories:_id, team_id, repository, date, area|changeStorySessions:_id, team_id, story_id|changeWorks:_id, team_id, kind|chatAuthors:_id|chatChannels:_id|chatMessages:_id, channel_id, thread_root_id|chatReactions:_id, message_id|chatReads:_id, channel_id|chatSlackLinks:_id, chat_channel_id, team_id|chatSlackPeople:_id, team_id, codecast_user_id|checkouts:_id, workspace|codeComments:_id, pull_request_id, repository, file_path, created_at|comments:_id|commitCi:_id|commits:_id|composerSuggestions:_id|conversationPages:_id|dataResults:_id, doc_id|decisionDetails:_id|decisionStacks:_id|decisionThreads:_id|deployDetails:_id|deployLines:_id|deployProductions:_id, workspace|deployReach:_id|deployTargets:_id, workspace|docDetails:_id|docs:_id|envStandings:_id|expectationsOverview:_id|externalEvents:_id, team_id, conversation_id, pr_id, task_id, repository, created_at|flowMaps:_id|foreignTriggers:_id|guestSuggestions:_id, conversation_id|handledDecisions:_id|harnessChanges:_id|initiativeUpdates:_id, initiative_id|initiatives:_id, short_id|issueSyncSources:_id, project_id|lineCards:_id, project_id|lineDeploys:_id, project_id|lineDispatch:_id|lineGraphEditability:_id|lineGraphVersions:_id, workflow_id|lineLabels:_id, run_id|lineOccurrences:_id, project_id|lineReviews:_id|lineStages:_id|lineTimeline:_id, at|lineTries:_id, project_id|liveElements:_id, doc_id|liveFlows:_id, team_id|liveHeads:_id|liveVersions:_id, doc_id|machineResources:_id|managedSessions:_id|mcpServerTools:_id, server_id|mcpServers:_id|meetingBotSettings:_id|meetingBots:_id|meetingCalendarEvents:_id|messageFeed:_id, timestamp|messageGists:_id|messageLinks:_id, conversation_id|modObjects:_id|modState:_id|mods:_id|mySends:_id, timestamp|notifications:_id|opsAppCalls:_id, source_id|opsApps:_id|opsCiRuns:_id|opsEvents:_id|opsGroups:_id, source_id|opsReplayTallies:_id|opsReplayTimelines:_id|opsReplays:_id|opsSamples:_id, group_id|opsSources:_id|opsWatchSeries:_id|opsWatches:_id|orgLog:_id|orgLogRows:_id, batch|orgPersonDetails:_id|orgProposalChanges:_id, proposal_id|orgProposals:_id|orgTemplateInstances:_id|orgWaiting:_id|pageEmbeds:_id|pageThreads:_id|pendingPermissions:_id, conversation_id|permissionRules:_id|pipelines:_id, workspace|planDetails:_id|plans:_id|prGuides:_id|priorities:_id, workspace|priorityDetails:_id|priorityRanks:_id|priorityShips:_id|projectExpectations:_id|projectOutputs:_id|projectRepoLinks:_id, project_id|projectTeammateSources:_id|projectUpdates:_id, project_id|projects:_id|pullRequestDetails:_id|pullRequestSessions:_id, conversation_id|pullRequests:_id|quoteDrafts:_id, conversation_id, client_id|repoBrowse:_id, scope, repository|repoBrowseAccess:_id, scope, repository|repoFlows:_id, root, repository|repoIcons:_id, workspace|runGraphs:_id|savedViews:_id|secretHistory:_id|secrets:_id, name|sessionCommands:_id|sessionDecisions:_id|sessionFlows:_id, graph_hash|sessionGoals:_id|sessionIndex:_id|sessionNarratives:_id|sessionNotify:_id|sessionOwners:_id|sessionReads:_id, conversation_id|sessionRecaps:_id|sessions:_id|settingsData:_id|shipTargets:_id|shippingRuns:_id, workspace|shippingShippers:_id, workspace|sideAnswers:_id, conversation_id|signals:_id|stationInputs:_id|taskComments:_id|taskEvidence:_id|tasks:_id|teamDeploys:_id, workspace|teamKitItems:_id|teamPrompts:_id, team_id, date|threadInbox:_id, kind, team_id, channel_id, conversation_id, task_id|trialCards:_id, project_id|trialProjects:_id|trialRuns:_id, project_id|trialSpend:_id|userRepoIcons:_id, repo_key|vaultGroups:_id|viewerRoles:_id|weeklyCards:_id|workflowRuns:_id, workflow_id|workflows:_id";

const SYSTEM_TABLES = {
  meta: "key",
  // Indexed by latestTimestamp so the on-disk store can be pruned (LRU + TTL)
  // instead of growing forever — one row per conversation ever opened.
  conversationMessages: "convId, latestTimestamp",
  // The complete navigable user-message list (getUserMessages), one small row
  // per conversation. Its own table, not a field on conversationMessages: the
  // two lists arrive from different subscriptions at different times, and a
  // shared row would need a read-modify-write per flush to avoid one list
  // clobbering the other. Pruned in lockstep with conversationMessages.
  conversationUserMessages: "convId",
  // No index, on purpose. Every dispatch puts a row here and deletes it on ack,
  // and Chromium never removes the index entry of a deleted row while a
  // connection stays open: a read through the index steps over every dead
  // entry since boot to learn the table is empty. With a `ts` index, loading
  // this empty table took 476ms in a day-old tab (3ms by primary key) and
  // pinned the desktop app's browser process. loadOutbox sorts the few live rows.
  dispatchOutbox: "id",
  // One row: the highest stamp an outbox row was stored under, read and written in the
  // enqueue's transaction so a new row is stamped without reading every outbox row (F39).
  [OUTBOX_STAMP_STORE]: "key",
} as const;

/** Stable serialization of the derived collection schema (sorted). */
export function cacheSchemaSignature(): string {
  return Object.keys(COLLECTION_INDEXES)
    .sort()
    .map((k) => `${k}:${COLLECTION_INDEXES[k]}`)
    .join("|");
}

class CacheDB extends Dexie {
  meta!: Dexie.Table<{ key: string; value: any }, string>;
  conversationMessages!: Dexie.Table<{ convId: string; messages: any[]; latestTimestamp: number; pagination: any }, string>;
  conversationUserMessages!: Dexie.Table<{ convId: string; userMessages: any[] }, string>;
  dispatchOutbox!: Dexie.Table<OutboxEntry, string>;
  dispatchOutboxStamp!: Dexie.Table<{ key: string; ts: number }, string>;

  constructor() {
    super("codecast-store");
    this.version(CACHE_SCHEMA_VERSION).stores({ ...COLLECTION_INDEXES, ...SYSTEM_TABLES });
  }
}

const db = new CacheDB();

// A schema upgrade needs every other Codecast tab on this origin to release
// its connection; a tab that is mid-hydration for a few seconds holds the
// upgrader, and every outbox write in THIS tab queues behind the blocked open
// ("durable enqueue still uncommitted"). Dexie's own warning reads as noise —
// name the cause so the fix (close/reload other tabs) is obvious. The store
// hears about it too: of every way a durable write can stall, this is the one
// the user can end themselves, so the storage banner names it instead of
// reporting a generic slowdown.
let upgradeBlockedListener: ((blocked: boolean) => void) | null = null;
// Event bookkeeping for the hooks below: a close this window caused, whether
// it has read a populated cache, and whether its own purge is running.
let closeExpected: "purge" | "versionchange" | "reopen" | null = null;
let cacheServed = false;
let purgeInProgress = false;
export function setUpgradeBlockedListener(fn: ((blocked: boolean) => void) | null) {
  upgradeBlockedListener = fn;
}
if (PERSISTENCE_AVAILABLE) {
  db.on("blocked", (ev: any) => {
    console.warn(
      `[idbCache] codecast-store upgrade to schema v${CACHE_SCHEMA_VERSION} is blocked by another Codecast tab still on schema v${Math.ceil((ev?.oldVersion ?? 0) / 10)} — close or reload other tabs`,
    );
    upgradeBlockedListener?.(true);
  });
  // "ready" fires once the open (and so the upgrade) went through; sticky so
  // it also fires for a reopen after a versionchange close.
  db.on("ready", () => { upgradeBlockedListener?.(false); }, true);
  // The other side (this tab is the holder) is Dexie's default versionchange
  // handler: it closes with auto-reopen so the upgrader can proceed.

  // What happens to the database underneath this window, recorded so a lost
  // or purged cache leaves a trace (store/cacheEvents.ts). Dexie fires
  // `close` for every close, its own included, so the closes this window
  // expects (a purge, a versionchange, a reopen that failed) are named and
  // the rest are the browser force-closing the store.
  db.on("versionchange", (ev: any) => {
    closeExpected = "versionchange";
    recordCacheEvent("db-versionchange", { oldVersion: ev?.oldVersion ?? null, newVersion: ev?.newVersion ?? null });
  });
  db.on("close", () => {
    const expected = closeExpected;
    closeExpected = null;
    if (expected) return;
    recordCacheEvent("db-closed", { servedCache: cacheServed });
  });
  // A database created from nothing. At first boot that is ordinary; after
  // this window already read a populated cache, and outside its own purge,
  // the store was lost under a running window.
  db.on("populate", () => {
    // The purge's own reopen is covered by its "purge" event. A first boot
    // and a store lost before boot look the same here, so only a loss under
    // a window that was already reading the cache is reported.
    if (purgeInProgress) return;
    recordCacheEvent("db-created", { servedCache: cacheServed }, { report: cacheServed });
  });
}

const COLLECTION_TABLES: Record<string, Dexie.Table<any, string>> = Object.fromEntries(
  COLLECTION_STORE_KEYS.filter((key) => (db as any)[key]).map((key) => [key, (db as any)[key]])
);

// The schema is derived from the registry, so every registered collection has
// a table by construction; this list should always be empty. Kept as a loud
// runtime guard (a registered collection with no table would reject
// loadCache's Promise.all and silently disable the ENTIRE cache).
export const MISSING_COLLECTION_TABLES: string[] = COLLECTION_STORE_KEYS.filter(
  (key) => !(db as any)[key]
);
if (MISSING_COLLECTION_TABLES.length > 0) {
  console.error(
    `[idbCache] registry collections missing Dexie tables: ${MISSING_COLLECTION_TABLES.join(", ")}`
  );
}

const META_KEYS = new Set<string>(META_STORE_KEYS);

// Meta keys the registry no longer names. Nothing reads them and nothing
// deleted them: the desktop app still held a 12 MB `messages` blob from
// before conversationMessages (2026-11-21). Dropped at boot; a key leaving
// the registry joins this list.
export const RETIRED_META_KEYS = ["messages", "pagination", "sidePanelOpen", "sidePanelUserClosed", "teamUnreadCount"];
let retiredMetaSwept = false;

let _hydrating = false;

// What each collection table currently holds on disk, by id → row reference.
// Lets writePatchesToIDB persist only the rows that actually changed (and delete
// the ones that disappeared) instead of clearing + re-pouring the whole table.
// Seeded from loadCache so the first post-hydrate write diffs against disk, not
// an empty set (which would leave pruned rows stranded as ghosts).
const lastPersisted = new Map<string, Map<string, any>>();

// Test hook: the shadow lives at module scope and would otherwise leak across
// tests that reset the underlying storage out from under it.
export function _resetPersistedShadow() {
  lastPersisted.clear();
}

// Test hook: Dexie copies the IndexedDB API into the instance at construction
// and remembers a failed open, so a test running after another file already
// touched the singleton (no IndexedDB in the process then) must hand the
// instance fake-indexeddb and reopen it.
export function _reopenForTests(deps: { indexedDB: unknown; IDBKeyRange: unknown }): Promise<unknown> {
  Object.assign((db as any)._deps, deps);
  rowsMissedDisk = false;
  purgeOwed = false;
  unreadKeys.clear();
  db.close();
  return db.open();
}

// A top-level store key is durable iff it maps to a dedicated collection table
// or is whitelisted as a meta blob. Keys that satisfy neither are silently
// dropped on write — the class of bug that lost pending user messages.
export function isPersistedStoreKey(key: string): boolean {
  return isPersistedClientStoreKey(key);
}

const PENDING_INPUT_PREFIX = "pendingInput:v1:";
let pendingJournalFlush: Promise<void> | null = null;
let pendingJournalEpoch = 0;

function pendingInputKey(ownerId: string, id: string): string {
  return `${PENDING_INPUT_PREFIX}${ownerId}:${id}`;
}

// Pending input's owner: the loaded user row, else (on /start right after
// sign-up) the token's principal, the key hydration reads it back under. With
// neither, composers refuse the send (lib/signInToSend) and nothing is saved.
export function pendingInputOwner(currentUserId?: string | null): string | null {
  return currentUserId ?? authPrincipal.current() ?? null;
}

export function persistPendingMessageChanges(before: PendingMessages, after: PendingMessages, ownerId?: string): void {
  if (!PERSISTENCE_AVAILABLE || before === after) return;
  const writes = pendingMessageWrites(before, after);
  const owner = writes.length ? pendingInputOwner(ownerId) : null;
  if (!owner) return;
  writePendingMessageJournal(localStorage, owner, writes);
  void flushPendingMessageJournal().catch(error => captureException(error, { tags: { source: "pending-input-journal" } }));
}

export function flushPendingMessageJournal(): Promise<void> {
  if (pendingJournalFlush) return pendingJournalFlush;
  const epoch = pendingJournalEpoch;
  const run = async () => {
    for (;;) {
      if (epoch !== pendingJournalEpoch) return;
      const batches = readPendingMessageJournal(localStorage);
      if (!batches.length) return;
      await db.transaction("rw", db.meta, async () => {
        for (const batch of batches) {
          for (const write of batch.writes) {
            const key = pendingInputKey(batch.ownerId, write.id);
            const previous = await db.meta.get(key);
            const value = applyPendingMessageWrite(previous?.value, write);
            await db.meta.put({ key, value });
          }
        }
      });
      if (epoch !== pendingJournalEpoch) return;
      for (const { key } of batches) localStorage.removeItem(key);
    }
  };
  pendingJournalFlush = run().finally(() => { pendingJournalFlush = null; });
  return pendingJournalFlush;
}

async function loadPendingInput(ownerId?: string): Promise<PendingMessages> {
  if (!ownerId) return {};
  await flushPendingMessageJournal();
  return db.transaction("rw", db.meta, async () => {
    const legacy = await db.meta.get("pendingMessages");
    const cachedUser = await db.meta.get("currentUser");
    if (legacy?.value && cachedUser?.value?._id === ownerId) {
      for (const write of pendingMessageWrites({}, legacy.value)) {
        const key = pendingInputKey(ownerId, write.id);
        if (await db.meta.get(key)) continue;
        await db.meta.put({ key, value: applyPendingMessageWrite(undefined, write) });
      }
      await db.meta.delete("pendingMessages");
    }
    const queued = await db.meta.get("queuedMessages");
    if (queued?.value && cachedUser?.value?._id === ownerId) {
      for (const write of pendingMessageWrites({}, importLegacyQueuedMessages(queued.value))) {
        await db.meta.put({ key: pendingInputKey(ownerId, write.id), value: applyPendingMessageWrite(undefined, write) });
      }
      await db.meta.delete("queuedMessages");
    }
    const rows = await db.meta.where("key").startsWith(`${PENDING_INPUT_PREFIX}${ownerId}:`).toArray();
    const { kept, retired } = retireStalePendingRecords(rows.map(row => row.value), Date.now());
    for (const row of retired) await db.meta.put({ key: pendingInputKey(ownerId, row.id), value: row });
    return pendingMessagesFromRecords(kept);
  });
}

const ownershipApi = createCacheOwnership({
  db,
  sessions: COLLECTION_TABLES.sessions,
  pendingInputPrefix: PENDING_INPUT_PREFIX,
  purge: (opts) => runPurge(opts),
  onServed: () => { cacheServed = true; },
});
const { persistenceOwned, writeOwnerStamp } = ownershipApi;
export const { ensureCacheOwnership, _cacheOwnerForTests } = ownershipApi;

const metaWriter = createCoalescedWriter((key, value) => { db.meta.put({ key, value }).catch(() => {}); }, 250);
connectLivenessLane({
  db,
  tables: COLLECTION_TABLES,
  lastPersisted,
  writable: () => !_hydrating && persistenceOwned(),
  flushMeta: () => metaWriter.flush(),
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { metaWriter.flush(); flushLivenessWrites(); });
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    metaWriter.flush();
    flushLivenessWrites();
  });
}

// A boot retention pass can shed most of a table at once: the first boot with
// externalEvents retention drops 136,209 rows from a 153,681-row cache. As one
// bulkDelete that queued for 422 ms on the main thread and held the table for
// 12 s (measured on a copy of that cache). In batches each queue is a few
// milliseconds, the window paints between them, and a write to the table
// waits behind one batch instead of the whole pass.
export const RETENTION_DELETE_BATCH = 2_000;

export async function deleteInBatches(
  table: { bulkDelete: (ids: string[]) => PromiseLike<unknown> },
  ids: string[],
  batch = RETENTION_DELETE_BATCH,
): Promise<void> {
  try {
    for (let i = 0; i < ids.length; i += batch) await table.bulkDelete(ids.slice(i, i + batch));
  } catch {
    // What is left on disk goes at the next boot's pass.
  }
}

export function writePatchesToIDB(patches: Patch[], state: any) {
  if (_hydrating || !persistenceOwned()) return;
  // Every writer a window installs (host, follower, boot) lands here, so this
  // is where a tab an agent drives keeps its arrangement off the shared disk.
  patches = persistableFromThisTab(patches);

  const affectedKeys = new Set<string>();
  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length > 0) affectedKeys.add(String(path[0]));
  }

  for (const key of affectedKeys) {
    if (key === "pendingMessages" || key === "queuedMessages") continue;
    const table = COLLECTION_TABLES[key];
    if (table) {
      const data = state[key];
      if (data && typeof data === "object") {
        const prevShadow = lastPersisted.get(key);
        const pending = state.pending || {};
        // NEVER wipe the cache from a store-shrink: durableDeletes keeps every
        // delete that nothing authorized (an exclude, a stub id, a snapshot
        // prune) on disk AND in the shadow, so a whole-collection wipe is
        // structurally impossible. The rule and its reasons live there.
        // The patches name the rows this write touched, so only those are compared: a write
        // of a few rows into a big collection costs the rows. A whole-collection replace,
        // or snapshot drops only a full diff can find, take the full diff.
        // A row whose change is only liveness fields waits for the liveness lane's flush.
        const ids = holdLivenessRows(key, prevShadow, prevShadow && !hasSnapshotDrops(key) ? patchedIds(patches, key) : null, data, state);
        let puts: any[];
        let deletes: string[];
        if (prevShadow && ids) {
          ({ puts, deletes } = diffPatchedRows(prevShadow, data, ids, (id) => deleteAllowed(key, id, pending)));
        } else {
          const diff = diffCollection(prevShadow, data);
          puts = diff.puts;
          deletes = durableDeletes(key, diff.deletes, pending, prevShadow, diff.next);
          lastPersisted.set(key, diff.next);
        }
        if (puts.length || deletes.length) {
          // One transaction so a row is never momentarily absent: removed rows
          // and changed rows commit together, and unchanged rows are never
          // touched. Replaces the old clear()+bulkPut full-table rewrite.
          db.transaction("rw", table, async () => {
            if (deletes.length) await table.bulkDelete(deletes);
            if (puts.length) await table.bulkPut(puts);
          }).catch(() => {});
        }
      }
    } else if (unreadKeys.has(key)) {
      // One value holds the whole map, and this window never saw what the disk has in it.
      continue;
    } else if (key === "pending") {
      // The pending map goes to disk with the action that changed it, as its outbox row does: a lock that
      // waited for a quiet spell was lost with a page killed in between, and the reload showed a stale push
      // over its own parked write. (A big write plants a few hundred locks, never one per field it touches.)
      db.meta.put({ key, value: pendingForStructuredClone(state[key]) }).catch(() => {});
    } else if (key === "syncMeta") {
      if (!rowsMissedDisk) holdLivenessSyncMeta(state);
    } else if (META_KEYS.has(key)) {
      if (holdLiveMeta(key, state)) continue;
      // Any other meta blob: its latest value once per quiet spell, never once per action. Page hide flushes it.
      metaWriter.write(key, state[key]);
    }
  }
}

// Hydration-time retention policy — shared with the native engine (see
// cacheRetention.ts for the full rationale); re-exported for existing callers.
export { partitionSessionRetention, expireExcludeTombstones };

// Native kv-store can read SQLite on this thread (getItemSync). Web IndexedDB
// cannot; kill-and-reopen on desktop still hydrates under the boot shell via
// the async path. Returning null here makes hydrateInboxCacheFromIDB await
// loadCache as it always has.
export function loadCacheSync(
  _keys?: readonly string[],
  _context?: Record<string, any>,
): Record<string, any> | null {
  return null;
}

export function loadPaintCacheSync(): Record<string, any> | null {
  return null;
}

export async function loadCache(
  keys?: readonly string[],
  context: Record<string, any> = {},
): Promise<Record<string, any> | null> {
  try {
    const wanted = keys ? new Set(keys) : null;
    // Rows are trimmed by the locks in `pending`, so none is read while those are unread.
    if (wanted && !wanted.has("pending") && unreadKeys.has("pending")) {
      noteFailedRead(keys);
      return null;
    }
    if ((await ensureCacheOwnership()) === null) {
      if (db.hasFailed()) noteFailedRead(keys);
      // No collection row is served without a matching persisted user row.
      // Pending input is keyed by its owner, so the principal's own rows are
      // theirs whatever the rest of the disk holds; they are served even
      // before the user row commits (a read right after sign-in) so a typed
      // message is never withheld. Fail closed on whose rows: only the
      // stored token's principal, never a caller's claim about someone else.
      const principal = await authPrincipal.resolve();
      const wantsPending = !wanted || wanted.has("pendingMessages") || wanted.has("queuedMessages");
      const claimed = context.currentUser?._id;
      if (!principal || !wantsPending || (claimed !== undefined && claimed !== principal)) return null;
      const pendingMessages = await loadPendingInput(principal);
      if (Object.keys(pendingMessages).length === 0) return null;
      return { pendingMessages, queuedMessages: queuedMessagesFromPending(pendingMessages) };
    }
    const result: Record<string, any> = {};
    let hasData = false;

    const collectionEntries = Object.entries(COLLECTION_TABLES)
      .filter(([key]) => !wanted || wanted.has(key));
    const metaKeys = (keys ?? [...META_KEYS]).filter((key) => META_KEYS.has(key));
    const [collectionResults, metaRows] = await Promise.all([
      Promise.all(collectionEntries.map(([, table]) => table.toArray())),
      db.meta.bulkGet(metaKeys),
    ]);
    if (!retiredMetaSwept) {
      retiredMetaSwept = true;
      void db.meta.bulkDelete(RETIRED_META_KEYS).catch(() => {});
    }

    // Meta lookup first — the sessions retention pass below needs
    // liveInboxIdList and lastFocusedConversationId from the same snapshot.
    const metaByKey: Record<string, any> = { ...context };
    for (const row of metaRows) {
      if (row) metaByKey[row.key] = row.value;
    }

    collectionEntries.forEach(([key, table], i) => {
      let rows = collectionResults[i];
      // Seed the persistence shadow with what's on disk (even an empty table) so
      // the first write after hydrate diffs against reality and can prune rows
      // the server has since deleted.
      const shadow = new Map<string, any>();
      const validRow = collectionRowValidator(key);
      // Trim rows on the way in (see hydrateRow in the registry). Trimmed rows
      // are written straight back so disk shrinks with memory; the shadow then
      // holds the trimmed row (holding the on-disk original would pin the very
      // bytes we just dropped until the collection's next persist).
      const hydrateRow = collectionRowHydrator(key);
      const hydrateCtx = { pending: (metaByKey.pending as Record<string, any> | undefined) ?? {} };
      const trimmed: any[] = [];
      // Foreign documents persisted under the wrong collection (see validRow in
      // the registry) are excluded from hydration AND removed from disk, so the
      // cache self-heals instead of resurrecting phantoms on every load.
      const invalid: string[] = [];
      if (key === "sessions" && rows.length > 0) {
        const { keep, drop } = partitionSessionRetention(
          rows,
          metaByKey.liveInboxIdList,
          metaByKey.lastFocusedConversationId,
          Date.now(),
        );
        rows = keep;
        if (drop.length) table.bulkDelete(drop).catch(() => {});
      }
      // Collections that bound themselves at boot (COLLECTION_RETENTION).
      const retain = COLLECTION_RETENTION[key];
      if (retain && rows.length > 0) {
        const { keep, drop } = retain(rows, Date.now());
        rows = keep;
        if (drop.length) void deleteInBatches(table, drop);
      }
      if (rows.length > 0) {
        const map: Record<string, any> = {};
        for (const row of rows) {
          if (validRow && !validRow(row)) { invalid.push(row._id); continue; }
          const kept = hydrateRow ? hydrateRow(row, hydrateCtx) : row;
          if (kept !== row) trimmed.push(kept);
          map[row._id] = kept; shadow.set(row._id, kept);
        }
        if (Object.keys(map).length > 0) {
          result[key] = map;
          hasData = true;
        }
      }
      if (invalid.length) table.bulkDelete(invalid).catch(() => {});
      if (trimmed.length) table.bulkPut(trimmed).catch(() => {});
      lastPersisted.set(key, shadow);
    });

    for (const row of metaRows) {
      if (!row) continue;
      result[row.key] = row.value;
      hasData = true;
    }

    if (!wanted || wanted.has("pendingMessages") || wanted.has("queuedMessages")) {
      const ownerId = context.currentUser?._id ?? result.currentUser?._id ?? (await db.meta.get("currentUser"))?.value?._id;
      if (ownerId) {
        result.pendingMessages = await loadPendingInput(ownerId);
        result.queuedMessages = queuedMessagesFromPending(result.pendingMessages);
        hasData = true;
      }
    }

    // The conversations map is the sessions cache's twin (same ids, richer
    // metadata) persisted as ONE meta blob — every put structured-clones the
    // whole thing on the main thread, so an unpruned blob (measured at ~2,700
    // entries) costs hundreds of ms per write and at boot. Apply the same
    // retention policy; the pruned blob reaches disk on its next natural put.
    if (result.conversations && typeof result.conversations === "object") {
      const { keep } = partitionSessionRetention(
        Object.values(result.conversations),
        metaByKey.liveInboxIdList,
        metaByKey.lastFocusedConversationId,
        Date.now(),
      );
      const pruned: Record<string, any> = {};
      for (const row of keep) pruned[row._id] = row;
      result.conversations = pruned;
    }

    if (result.pending && typeof result.pending === "object") {
      result.pending = expireExcludeTombstones(result.pending, Date.now());
    }

    if (result.pending) overlayHeldLocks(result);
    for (const key of keys ?? META_KEYS) unreadKeys.delete(key);
  return hasData ? result : null;
  } catch {
    if (db.hasFailed()) noteFailedRead(keys);
    return null;
  }
}

export function setHydrating(v: boolean) {
  _hydrating = v;
}

// -- Per-conversation message cache --

// IDB writes are coalesced per conversation. setMessages fires on nearly every
// live-sync tick for the focused conversation, and each write serializes the
// ENTIRE conversation — message bodies carry inline images, so a single put can
// be multiple MB. Writing the whole thing on every appended message is pure
// waste: this row is a reload cache, not the live source of truth (the in-memory
// store is, and it still updates synchronously). We keep only the latest payload
// per conv and flush on a short trailing timer, collapsing a burst of N ticks
// into one write. The timer is scheduled once per burst (not reset on each
// write), so a continuous stream still flushes at most every DEBOUNCE_MS rather
// than starving. Reads consult the pending buffer first for read-your-writes,
// and page-hide flushes so an abrupt close still persists the freshest state.
type MessageSnapshot = { messages: any[]; pagination: any };
const _pendingMsgWrites = new Map<string, MessageSnapshot>();
const _inFlightMsgWrites = new Set<string>();
let _msgWriteTimer: ReturnType<typeof setTimeout> | null = null;
const MSG_WRITE_DEBOUNCE_MS = 300;

// On-disk prune of the conversationMessages store. Every conversation ever opened
// leaves a row (up to several MB with inline images) and nothing ever deleted it,
// so the store climbed unbounded (~445MB in a past incident). We cap it at the N
// most-recently-active conversations and drop anything past a TTL, ordered by the
// latestTimestamp index. Runs lazily off the write path — piggybacked on the
// debounced flush and throttled — never on the hot per-tick path. The cap sits
// near the session-row cache floor (partitionSessionRetention keeps ~1200 rows):
// a row the list can show should have its tail on disk, so the click is local.
const MAX_CACHED_CONVERSATIONS = 1000;
const CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PRUNE_THROTTLE_MS = 5 * 60 * 1000; // at most once per 5 min
const PROTECT_RECENT_MS = 10 * 60 * 1000; // never prune a conv touched this recently
// Wall-clock of the last write per conversation — a conversation open/on-screen is
// written continuously, so a recent touch marks it protected from pruning even if
// its newest message (its latestTimestamp) is old.
const _touchedAt = new Map<string, number>();
let _lastPruneAt = 0;

function _latestTs(messages: any[]): number {
  // Loop, not Math.max(...spread): spreading a long messages array risks a
  // call-stack overflow, and this now runs once per flush instead of per tick.
  let latest = 0;
  for (const m of messages) {
    const t = m?.timestamp || 0;
    if (t > latest) latest = t;
  }
  return latest;
}

function _flushMessageWrites(immediate = false) {
  if (_msgWriteTimer) {
    clearTimeout(_msgWriteTimer);
    _msgWriteTimer = null;
  }
  if (_pendingMsgWrites.size === 0) return;
  for (const [convId, snapshot] of _pendingMsgWrites) {
    if (_inFlightMsgWrites.has(convId)) continue;
    void _writeMessageSnapshot(convId, snapshot);
    if (!immediate) {
      if (_pendingMsgWrites.size > _inFlightMsgWrites.size) _scheduleMessageWrites(0);
      break;
    }
  }
  _maybePruneConversations();
}

async function _writeMessageSnapshot(convId: string, snapshot: MessageSnapshot) {
  _inFlightMsgWrites.add(convId);
  try {
    const { messages, pagination } = snapshot;
    const tail = persistedMessageTail(messages, pagination);
    await db.conversationMessages.put({ convId, messages: tail.messages, pagination: tail.pagination, latestTimestamp: _latestTs(tail.messages) });
    if (_pendingMsgWrites.get(convId) === snapshot) _pendingMsgWrites.delete(convId);
  } catch (error) {
    captureException(error, { tags: { source: "conversation-cache" } });
  } finally {
    _inFlightMsgWrites.delete(convId);
    const pending = _pendingMsgWrites.get(convId);
    if (pending && pending !== snapshot) _scheduleMessageWrites();
  }
}

function _scheduleMessageWrites(delay = MSG_WRITE_DEBOUNCE_MS) {
  if (!_msgWriteTimer) _msgWriteTimer = setTimeout(_flushMessageWrites, delay);
}

// Drop conversationMessages rows beyond the cap (oldest by latestTimestamp) and
// past the TTL, skipping any conversation currently buffered or recently touched
// (open/on-screen). Reads only primary keys off the latestTimestamp index, so the
// multi-MB message payloads are never loaded; best-effort and never throws.
async function _pruneConversations() {
  try {
    const now = Date.now();
    const protectedIds = new Set<string>(_pendingMsgWrites.keys());
    for (const [convId, ts] of _touchedAt) {
      if (now - ts <= PROTECT_RECENT_MS) protectedIds.add(convId);
      else _touchedAt.delete(convId); // let the recency map self-bound
    }

    // One WRITABLE transaction, even when nothing gets deleted. Each flush of a
    // streaming conversation moves its latestTimestamp and strands the old index
    // entry; Chromium deletes those dead entries as a cursor steps over them, but
    // only in a writable transaction. Read-only, this walk re-paid for every
    // entry stranded since boot (153ms for 1000 rows in a day-old tab, 9ms by
    // primary key); writable, each prune pays only for the churn since the last.
    await db.transaction("rw", db.conversationMessages, db.conversationUserMessages, async () => {
      // Ascending by latestTimestamp (oldest first); everything past the cap is the
      // least-recently-active tail. primaryKeys() reads the index only, not the rows.
      const orderedKeys = await db.conversationMessages.orderBy("latestTimestamp").primaryKeys();
      const overCap =
        orderedKeys.length > MAX_CACHED_CONVERSATIONS
          ? orderedKeys.slice(0, orderedKeys.length - MAX_CACHED_CONVERSATIONS)
          : [];
      const expired = await db.conversationMessages
        .where("latestTimestamp")
        .below(now - CONVERSATION_TTL_MS)
        .primaryKeys();

      const doomed = new Set<string>([...overCap, ...expired]);
      for (const id of protectedIds) doomed.delete(id);
      if (doomed.size > 0) {
        const ids = [...doomed];
        await db.conversationMessages.bulkDelete(ids);
        await db.conversationUserMessages.bulkDelete(ids);
      }
    });
  } catch {
    // Maintenance is best-effort — the durable cache tolerates skipped prunes.
  }
}

function _maybePruneConversations() {
  const now = Date.now();
  if (now - _lastPruneAt < PRUNE_THROTTLE_MS) return;
  _lastPruneAt = now;
  void _pruneConversations();
}

// Flush any buffered conversation writes immediately (e.g. on page hide).
export function flushConversationMessages() {
  _flushMessageWrites(true);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushConversationMessages);
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushConversationMessages();
  });
}

export type CachedConversation = {
  messages: any[];
  pagination: any;
  latestTimestamp: number;
  // Present when the navigator list was persisted for this conversation.
  userMessages?: any[];
};

async function _loadUserMessages(convId: string): Promise<any[] | undefined> {
  try {
    return (await db.conversationUserMessages.get(convId))?.userMessages;
  } catch {
    return undefined;
  }
}

export async function loadConversationMessages(convId: string): Promise<CachedConversation | null> {
  // Read-your-writes: a just-written-but-not-yet-flushed payload is the freshest
  // truth, so serve it before falling back to the persisted IDB row.
  const userMessages = await _loadUserMessages(convId);
  const pending = _pendingMsgWrites.get(convId);
  if (pending) {
    const tail = persistedMessageTail(pending.messages, pending.pagination);
    return { messages: tail.messages, pagination: tail.pagination, latestTimestamp: _latestTs(tail.messages), userMessages };
  }
  try {
    const row = await db.conversationMessages.get(convId);
    // A conversation whose navigator list landed before any message page did
    // still hydrates that list; the caller treats empty messages as a miss.
    if (!row) return userMessages ? { messages: [], pagination: undefined, latestTimestamp: 0, userMessages } : null;
    return { messages: row.messages, pagination: row.pagination, latestTimestamp: row.latestTimestamp, userMessages };
  } catch {
    return null;
  }
}

// Small row, written straight through: the store already dedups no-op ticks
// (setUserMessages), so every call here is a real change.
export function writeConversationUserMessages(convId: string, userMessages: any[]) {
  if (_hydrating || !persistenceOwned()) return;
  _touchedAt.set(convId, Date.now());
  db.conversationUserMessages.put({ convId, userMessages }).catch(() => {});
}

export function writeConversationMessages(convId: string, messages: any[], pagination: any) {
  if (_hydrating || !persistenceOwned()) return;
  _touchedAt.set(convId, Date.now());
  _pendingMsgWrites.set(convId, { messages, pagination });
  if (!_inFlightMsgWrites.has(convId)) _scheduleMessageWrites();
}

// -- Recovery from a failed open --
//
// Dexie tries a failing open four times, remembers the failure and rejects
// every later access without calling indexedDB.open again, so a window whose
// storage failed for a moment stayed without a disk copy until its reload
// (ct-121152). The next save opens the database again: once per attempt,
// shared by saves made together, with no timer of its own.
let reopening: Promise<void> | null = null;
// Set from the first reopen until the window reloads. Row writes made while
// the database was down are gone, so this window's sync cursors stay off disk:
// the next boot replays the log from the older ones and loses nothing.
let rowsMissedDisk = false;
// A purge that has not deleted the database yet, or failed to. Reopening then
// would bring back the rows it was meant to destroy.
let purgeOwed = false;
// The meta keys a boot asked for while the database could not be opened. This
// window's drafts, review notes and locks started empty, so writing them would
// erase what the disk still holds: they stay off disk until a read succeeds,
// which is the reload.
const unreadKeys = new Set<string>();

function noteFailedRead(keys: readonly string[] | undefined): void {
  for (const key of keys ?? META_KEYS) if (META_KEYS.has(key)) unreadKeys.add(key);
}

/** Whether this window runs beside saved drafts or notes it could not read at boot. */
export function savedDraftsUnread(): boolean {
  return unreadKeys.has("drafts") || unreadKeys.has("reviewComments");
}

/** The reopen a save must wait for, or null when the last open did not fail. */
function reopenAfterFailedOpen(): Promise<void> | null {
  if (reopening) return reopening;
  if (!db.hasFailed() || purgeOwed) return null;
  rowsMissedDisk = true;
  resetLivenessLane();
  closeExpected = "reopen";
  reopening = (async () => {
    try {
      await db.open();
    } finally {
      if (closeExpected === "reopen") closeExpected = null;
    }
    // Boot could not read whose rows these are, so it is settled before
    // anything is saved beside them or read from the outbox.
    await ensureCacheOwnership();
  })().finally(() => { reopening = null; });
  return reopening;
}

// -- Dispatch outbox: persist server-bound mutations until acknowledged --

// Return the real promises: the middleware's storage watchdog and outbox
// retirement need to observe commit/failure. Swallowing errors here would
// report a wedged IndexedDB as healthy.
export function enqueueDispatch(entry: OutboxEntry, opts?: OutboxEnqueueOptions): Promise<void | number> {
  // A write for an account this window no longer acts for parks nowhere: the
  // clear that follows the boundary unbinds the outbox, and this covers the
  // gap before that clear. Resolved, not rejected: it is not a storage fault.
  // Docs shots keep nothing, their outbox included.
  if (!persistenceOwned() || DOCS_SHOTS) return Promise.resolve();
  const put = () => putStampedOutboxRow(db, entry, !!opts?.keepStamp);
  const reopened = reopenAfterFailedOpen();
  if (!reopened) return put();
  // A purge or an account change that came while this save waited covers it
  // too: written now, the row would outlive the purge and could be sent as the
  // next account. It is dropped, not refused, or the engine would save it again.
  const account = authPrincipal.current();
  const purges = purgesAsked;
  const overtaken = () => purges !== purgesAsked || account !== authPrincipal.current();
  return reopened
    .then(() => (overtaken() ? undefined : put()))
    .catch((error) => { if (!overtaken()) throw error; });
}

export function removeDispatch(id: string): Promise<void> {
  return db.dispatchOutbox.delete(id);
}

export function updateDispatch(id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined): Promise<void> {
  if (!persistenceOwned() || DOCS_SHOTS) return Promise.resolve();
  return rewriteOutboxRow(db, id, edit);
}

export async function loadOutbox(): Promise<OutboxEntry[]> {
  try {
    if (reopening) await reopening;
    return (await db.dispatchOutbox.toArray()).sort((a, b) => a.ts - b.ts);
  } catch {
    return [];
  }
}

// -- One-time salvage of the retired local-first v2 databases (idbV2Salvage.ts) --
export function salvageLocalFirstV2Data(): Promise<number> {
  return salvageV2Outboxes((row) => db.dispatchOutbox.put(row as OutboxEntry));
}

// Sign-out purge: drop every locally persisted row (collections, messages,
// meta, parked outbox). The caller owns navigation/reload afterwards.
/** Dexie writes only the diffed rows and lands them itself; nothing is held
 *  back. The native engine schedules whole-blob writes and drains them here. */
export async function flushPersistence(): Promise<void> {}

/** Small settings kept on this device alone, read synchronously at boot. */
export function deviceStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

// Every window purges at an account boundary, and the signing-out window
// purges once more, awaited; concurrent callers share one delete.
let purging: Promise<void> | null = null;
// Counts the purges asked for from outside this module. The ownership check's
// own purge is left out: it clears the disk for the save that reopened it.
let purgesAsked = 0;

type PurgeOptions = {
  keepPendingInputFor?: string | null;
  /** Why, for the record (store/cacheEvents.ts). */
  reason?: string;
  detail?: Record<string, unknown>;
};

export function purgeLocalCache(opts?: PurgeOptions): Promise<void> {
  purgesAsked++;
  return runPurge(opts);
}

function runPurge(opts?: PurgeOptions): Promise<void> {
  if (purging) return purging;
  const keep = opts?.keepPendingInputFor ?? null;
  recordCacheEvent("purge", { reason: opts?.reason ?? "unspecified", keepPendingInputFor: keep, ...opts?.detail });
  purging = purgeLocalCacheNow(keep).finally(() => { purging = null; });
  return purging;
}

async function purgeLocalCacheNow(keepPendingInputFor: string | null): Promise<void> {
  purgeInProgress = true;
  try {
    await purgeLocalCacheSteps(keepPendingInputFor);
  } finally {
    purgeInProgress = false;
  }
}

async function purgeLocalCacheSteps(keepPendingInputFor: string | null): Promise<void> {
  pendingJournalEpoch++;
  clearPendingMessageJournal(localStorage);
  await pendingJournalFlush;
  _pendingMsgWrites.clear();
  // A meta value still waiting to be written belongs to the cache being purged.
  metaWriter.drop();
  resetLivenessLane();
  lastPersisted.clear();
  // A cache purged from under a signed-in principal (someone else's rows were
  // on disk) keeps that principal's own pending input: keyed by owner, it was
  // never the other account's, and a typed message must not vanish.
  let kept: Array<{ key: string; value: any }> = [];
  if (keepPendingInputFor) {
    try { kept = await db.meta.where("key").startsWith(`${PENDING_INPUT_PREFIX}${keepPendingInputFor}:`).toArray(); } catch { kept = []; }
  }
  closeExpected = "purge";
  purgeOwed = true;
  try {
    await db.delete();
    purgeOwed = false;
    unreadKeys.clear();
  } finally {
    closeExpected = null;
    // Dexie 4 does NOT reopen on its own after delete(): every later access
    // throws DatabaseClosedError. A signed-out page navigates away, but a
    // window that purged on an account boundary keeps running for the next
    // account, so reopen (an empty database with the current schema) now.
    await db.open().catch((error) => recordCacheEvent("db-open-failed", { step: "reopen-after-purge", error: String(error) }));
  }
  if (kept.length) await db.meta.bulkPut(kept);
  // Stamp the emptied disk at once, so the next window to boot reads an owner
  // instead of rows that name nobody and purging again: the principal it was
  // purged for, or the signed-out tombstone, which makes anything a sibling
  // re-persists for the account just left provably foreign.
  await writeOwnerStamp(keepPendingInputFor, keepPendingInputFor ? "purged-for-principal" : "purged-leaving-account");
}
