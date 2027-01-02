import { useCallback, useEffect, useMemo, useRef } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, syncLogScopeMetaKey, type CargoItem } from "../store/inboxStore";
import { admitUnheldSessions } from "../store/cacheRetention";
import { planCargoApply } from "../lib/syncLogCargo";
import { track } from "../lib/analytics";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { refetchDecisionsOfDocs } from "./useSyncDecisionDetail";
import { onSyncWake } from "./syncWake";
import { beginSyncInflight } from "../store/syncActivity";

// Sync-log client applier — the single catch-up path.
// Design: docs/architecture/sync-log-migration.md (pl-399, D7).
//
// The server keeps an append-only, per-scope action log with gap-free positions
// (convex/syncLog.ts). This hook holds one persisted cursor per scope
// (`synclog:v1:<scope_key>` in syncMeta) and, on every wake signal, replays
// (cursor, head]. Rows carry their changed fields (cargo, sync-log-cargo E6):
// a patch with a base row applies directly through the store's pending-aware
// merge, and byIds is used only for deletes of ids this replica holds (deletion
// truth is authorized absence — a scope-move revocation delete can never remove
// a row the viewer still holds through another scope), rows with no cargo or no
// base, partial cargo, and enrichment triggers (joins the replica cannot derive).
//
// Wake signals: a tiny getHeads live subscription (re-runs on semantic writes
// only — the interceptor's churn exemption keeps message-flush bumps out),
// debounced; plus visibility/focus/online and a slow interval, none of which
// are correctness dependencies — the cursor makes catch-up exact whenever it
// runs. The old Date.now()+overlap change feed survives in two roles here: a
// one-time upgrade BRIDGE (a warm cache drains getChangesSince from its legacy
// cursor, carrying the hard deletes of the away window, then the cursor is
// dropped once the log cursors are stamped; a cursor older than
// LEGACY_BRIDGE_MAX_AGE_MS resyncs every scope instead) and the dev-only directional
// shadow comparator (localStorage SYNCLOG_SHADOW=1) that asserts the log path
// is a superset of the legacy feed.

const api = _api as any;

type Collection =
  | "sessions"
  | "tasks"
  | "docs"
  | "plans"
  | "projects";

const ENTITY_COLLECTION: Record<string, Collection> = {
  conversations: "sessions",
  tasks: "tasks",
  docs: "docs",
  plans: "plans",
  projects: "projects",
};

const COLLECTIONS: Collection[] = [
  "sessions",
  "tasks",
  "docs",
  "plans",
  "projects",
];

// Legacy change-feed cursor — read once by the upgrade bridge, then dropped.
const LEGACY_META_KEY = "changefeed:v1";
const LEGACY_OVERLAP_MS = 10_000;
const LEGACY_FEED_LIMIT = 1000;
const LEGACY_MAX_PAGES = 50;
// The bridge is worth running only for a cursor it can drain in one run. A
// page of the legacy feed moved 148 s of history and took 14.6 s on prod
// (2026-10-23), so an hour of history is ~25 pages and ~6 minutes, with every
// floor held closed until the scopes stamp. An older cursor (a cache last
// opened before the cutover) would replay for days and never reach the scopes,
// so it takes the resync contract instead: full crawl backfill, scopes at head.
export const LEGACY_BRIDGE_MAX_AGE_MS = 60 * 60 * 1000;

// Single definition lives in the store (stampSyncAck's immediate-retire branch
// reads the same key); re-exported here for the applier's tests.
export const scopeMetaKey = syncLogScopeMetaKey;

const RANGE_LIMIT = 500;

// Latches off for the session if the server rejects the `cargo` arg (a web
// bundle that shipped before its convex deploy, or a convex revert): catch-up
// then runs on thin rows + byIds instead of dying — the same self-heal shape as
// the dispatch ack flag.
let cargoSupported = true;

function cargoEnabled(): boolean {
  if (!cargoSupported) return false;
  try {
    return typeof localStorage === "undefined" || localStorage.getItem("SYNCLOG_CARGO_OFF") !== "1";
  } catch {
    return true;
  }
}

async function queryRange(convex: any, args: Record<string, any>): Promise<any> {
  const withCargo = cargoEnabled();
  try {
    return await convex.query(api.syncLog.getRange, { ...args, ...(withCargo ? { cargo: true } : {}) });
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (withCargo && /ArgumentValidationError/i.test(msg) && /cargo/.test(msg)) {
      cargoSupported = false;
      console.warn("[syncLog] server lacks cargo — falling back to thin ranges");
      return await convex.query(api.syncLog.getRange, args);
    }
    throw e;
  }
}
const MAX_RANGE_PAGES = 50;
// Head-movement debounce: positions are cumulative, so batching bursts loses
// nothing; it just turns a fan-out's write burst into one catch-up cycle.
const HEADS_DEBOUNCE_MS = 1500;
// Safety-net interval; the subscription + wake events are the real triggers.
const TICK_MS = 60_000;

export type FeedChange = { entity_type: string; entity_id: string };

export function emptyIdsByCollection(): Record<Collection, string[]> {
  return { sessions: [], tasks: [], docs: [], plans: [], projects: [] };
}

// Pure: collapse change events into per-collection deduped id lists — the
// applyEntityIds input. The op is deliberately ignored: deletion truth is
// authorized absence (the byIds fetch omitting the id), never the event's op,
// so upserts and deletes take the same path. Used by both the log applier and
// the legacy bridge; unit-tested.
export function planFeedApply(changes: FeedChange[]): Record<Collection, string[]> {
  const plan = emptyIdsByCollection();
  const seen = new Set<string>();
  for (const c of changes) {
    const coll = ENTITY_COLLECTION[c.entity_type];
    if (!coll) continue;
    const key = `${coll}:${c.entity_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    plan[coll].push(c.entity_id);
  }
  return plan;
}

// Every server-side *byIds query hard-caps its input at 300 ids (they
// `ids.slice(0, 300)`). Fetch in ≤300-id chunks so ids past the cap are never
// silently un-fetched — an un-returned id is treated as "gone or no longer
// visible" and would be pruned.
export const BYIDS_CHUNK = 300;

// tasks.webGetByIds sends each task with its whole comment thread and every
// commenting session's identity and access check (tasks.ts enrichTasks). 300
// comment-heavy tasks pass Convex's 4,096 reads per call, the call throws, and
// the sync log's catch-up retries the same page forever, so that scope stops
// applying changes (2026-12-19 from 23:00 UTC, ~50 refused calls an hour).
export const TASK_THREADS_PER_CALL = 50;

export function byIdsChunkFor(coll: Collection): number {
  return coll === "tasks" ? TASK_THREADS_PER_CALL : BYIDS_CHUNK;
}

export function chunkIds(ids: string[], size: number = BYIDS_CHUNK): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

async function batchGetChunk(convex: any, coll: Collection, ids: string[]): Promise<any[]> {
  switch (coll) {
    case "sessions":
      return (await convex.query(api.conversations.getInboxSessionsByIds, { ids }))?.sessions ?? [];
    case "tasks":
      return (await convex.query(api.tasks.webGetByIds, { ids }))?.items ?? [];
    case "docs":
      return (await convex.query(api.docs.webGetByIds, { ids }))?.docs ?? [];
    case "plans":
      return (await convex.query(api.plans.webGetByIds, { ids })) ?? [];
    case "projects":
      return (await convex.query(api.projects.webGetByIds, { ids })) ?? [];
  }
}

// Per-collection batch fetch of CURRENT state for a set of ids. Each returns rows
// in the exact shape its live channel syncs, so syncTable merges them cleanly.
export async function batchGet(convex: any, coll: Collection, ids: string[]): Promise<any[]> {
  if (!ids.length) return [];
  const rows: any[] = [];
  for (const chunk of chunkIds(ids, byIdsChunkFor(coll))) {
    rows.push(...(await batchGetChunk(convex, coll, chunk)));
  }
  return rows;
}

// Stage two: fetch current state for a set of per-collection ids, overlay what
// the authorized query returned, prune what it omitted. Shared by the log
// applier, the legacy bridge and the sessions floor's warm-cache probe; apply
// is idempotent. `fromLog` marks the ids as a change stream's rather than a
// surface's own request: a session this replica does not hold enters only if
// hydration would keep it (admitUnheldSessions). The log carries every write to
// every session the viewer owns, and a bulk restamp of old ones (a team mapping
// backfill re-resolving each session in a repository) otherwise streams the
// viewer's whole history back into a map that never prunes. Measured
// 2026-10-08: 1,200 rows at boot, 10,400 half an hour later, and every
// O(sessions) subscriber paying for all of them on each push.
export async function applyEntityIds(
  convex: any,
  idsByCollection: Record<Collection, string[]>,
  opts: { fromLog?: boolean } = {},
): Promise<Set<string>> {
  const applied = new Set<string>();
  const store = useInboxStore.getState();
  for (const coll of COLLECTIONS) {
    const ids = idsByCollection[coll];
    if (!ids?.length) continue;
    // Lift any prior exclude so a re-shared / restored entity isn't skipped by
    // the delta merge, THEN overlay current state.
    store.clearFeedExcludes(coll, ids);
    const rows = await batchGet(convex, coll, ids);
    const state = useInboxStore.getState();
    let admitted = rows;
    if (coll === "sessions" && opts.fromLog) {
      const unheld = rows.filter((r: any) => heldRow(state, coll, String(r._id)) === undefined);
      if (unheld.length) {
        const ok = new Set(admitUnheldSessions(unheld, Object.values(state.sessions), state.liveInboxIdList, state.currentSessionId, Date.now()));
        admitted = rows.filter((r: any) => !unheld.includes(r) || ok.has(r));
      }
    }
    if (admitted.length) store.syncTable(coll, admitted as any, { isDelta: true } as any);
    const present = new Set(rows.map((r: any) => String(r._id)));
    for (const id of ids) {
      if (present.has(id)) applied.add(`${coll}:${id}`);
    }
    noteShadowApplied(ids.map((id) => `${coll}:${id}`));
    // An id the authorized query did NOT return is gone or no longer visible —
    // prune it (durable exclude). This is the ONLY deletion path: a log
    // `delete` action never prunes by itself (it is scope-local).
    const missing = ids.filter((id) => !present.has(id));
    if (missing.length) store.pruneFeedEntities(coll, missing);
    if (missing.length && coll === "docs") await refetchDecisionsOfDocs(convex, missing);
  }
  return applied;
}

// Does this replica hold the entity? Sessions have three twins (the inbox
// row, the conversation meta and the message list) and a per-view open
// conversation can be held without an inbox row, so a delete probe must count
// all three — pruneFeedEntities clears all three.
function heldRow(state: any, coll: Collection, id: string): any {
  const row = state[coll]?.[id];
  if (row !== undefined || coll !== "sessions") return row;
  return state.conversations?.[id] ?? state.messages?.[id];
}

type LogAction = {
  position: number;
  entity_type: string;
  entity_id: string;
  op: string;
  // Cargo (sync-log-cargo E1/E6): present when the server shipped the changed
  // fields; absent means "fetch through byIds" (old rows, kill switch).
  patch?: Record<string, any>;
  unset?: string[];
  full?: boolean;
  partial?: boolean;
};

// Apply one scope's range page: scope lifecycle first, then acked-pending
// retirement (BEFORE the overlay, so authoritative post-write rows land
// unblocked), then stage two, then the cursor advance. `purgedTeams` collects
// team ids revoked in this page so the caller's heads loop can skip their
// (stale) heads instead of restamping a cursor the purge just dropped.
async function applyLogPage(
  convex: any,
  scopeKey: string,
  actions: LogAction[],
  from: number,
  upTo: number,
  purgedTeams: Set<string>,
): Promise<void> {
  const store = useInboxStore.getState();
  const entityActions: LogAction[] = [];
  for (const a of actions) {
    if (a.entity_type === "scope") {
      if (a.op === "scope_removed") {
        store.purgeTeamScopeRows(a.entity_id);
        store.clearSyncMeta(scopeMetaKey(`team:${a.entity_id}`));
        purgedTeams.add(a.entity_id);
      } else if (a.op === "scope_added") {
        // Cold-start the new team scope: its cursor stamps on the next heads
        // pass, and clearing the workspace backfill marks (ALL wsArgs variants
        // for the scope) makes the crawls run a full backfill when the
        // workspace becomes active. The one-shot floors (plans and projects
        // have no crawl) recut on the epoch bump; a rejoin also lifts the
        // revocation purge's excludes — without this, rows purged on
        // scope_removed would be dropped by every delta merge after rejoining.
        store.clearCrawlMetaForScope(`team:${a.entity_id}`);
        store.liftScopeExcludes(`team:${a.entity_id}`);
        store.bumpSyncLogFloorEpoch();
        purgedTeams.delete(a.entity_id);
      }
      continue;
    }
    if (a.entity_type === "member") {
      // A teammate left this team (the row rides the TEAM's scope, entity_id
      // is the departed user): their rows leave the team feed cache, which
      // only grows and hears of removals from nowhere else. Conversations
      // never fan out to a team scope, so no per row delete will follow.
      if (a.op === "scope_removed" && scopeKey.startsWith("team:")) {
        store.purgeMemberTeamRows(scopeKey.slice(5), a.entity_id);
      }
      continue;
    }
    entityActions.push(a);
  }
  store.retireAckedPending(scopeKey, upTo);
  // Cargo first (E6): actions that carry their fields apply directly through
  // the store's pending-aware merge; everything else — deletes (authorized
  // absence, E5), rows with no base, partial cargo, and enrichment triggers —
  // goes through the byIds path exactly as before. Dedupe keeps the LAST
  // action per entity (planFeedApply's rule), so a coalesced page applies once.
  const byIds: FeedChange[] = [];
  const latest = new Map<string, LogAction>();
  for (const a of entityActions) latest.set(`${a.entity_type}:${a.entity_id}`, a);
  let direct = 0;
  const state = useInboxStore.getState();
  // The page's direct writes are collected and applied in one store action
  // each (seeds per collection, cargo merges together): a store action costs
  // O(collection) however few rows it touches, so one per row froze the tab
  // for seconds a page while a restamp backlog drained.
  const seeds = new Map<Collection, any[]>();
  const merges: Array<{ action: LogAction; refetch: boolean; item: CargoItem }> = [];
  for (const a of latest.values()) {
    const coll = ENTITY_COLLECTION[a.entity_type];
    if (!coll) continue;
    const existing = heldRow(state, coll, a.entity_id);
    if (a.op !== "upsert") {
      // A delete for an id this replica does not hold has nothing to prune and
      // needs no authorized-absence probe (review: private rows in a team used
      // to cost every member a byIds call per edit).
      if (existing !== undefined) byIds.push(a);
      continue;
    }
    if (!a.patch) { byIds.push(a); continue; }
    if (a.full && !existing) {
      // A sessions row is never seeded from cargo: an inbox row must carry
      // its triage stamps and liveness facts (the projection strips them),
      // and a stamp-less seed would render as a blank card. byIds only.
      if (coll === "sessions") { byIds.push(a); continue; }
      // A whole raw document with no base: lift any exclude and seed the row,
      // then refetch — a full cargo is the document minus churn/denylisted
      // fields and carries none of the enrichment joins, so the seed makes the
      // row visible now and byIds completes it a round trip later.
      const plan = planCargoApply(coll, a, undefined);
      const rows = seeds.get(coll) ?? [];
      rows.push({ _id: a.entity_id, ...plan.fields });
      seeds.set(coll, rows);
      direct++;
      byIds.push(a);
      continue;
    }
    if (!existing) { byIds.push(a); continue; }
    // A full cargo WITH a base merges like any patch (review): overlaying it
    // wholesale would drop the row's enrichment and churn fields.
    const plan = planCargoApply(coll, a, existing, state.currentUser?._id);
    merges.push({ action: a, refetch: !!plan.refetch, item: { coll, id: a.entity_id, fields: plan.fields, unset: plan.unset } });
  }
  for (const [coll, rows] of seeds) {
    state.clearFeedExcludes(coll, rows.map((r) => r._id));
    state.syncTable(coll, rows as any, { isDelta: true } as any);
  }
  if (merges.length) {
    const applied = state.applyCargoBatch(merges.map((m) => m.item));
    merges.forEach((m, i) => {
      if (!applied[i]) { byIds.push(m.action); return; }
      direct++;
      if (m.refetch) byIds.push(m.action);
    });
  }
  state.noteSyncLogApply(direct, byIds.length);
  tallyApply(direct, byIds.length);
  if (byIds.length) await applyEntityIds(convex, planFeedApply(byIds), { fromLog: true });
  advanceScope(scopeKey, from, upTo);
}

/**
 * The cursor moves on only from where its page began. The disk's older rows can join mid-page with a lower cursor
 * (store/lateDisk): passing over it would skip what lies between, so the page's run ends and the next one starts there.
 */
function advanceScope(scopeKey: string, from: number, upTo: number): void {
  if (rewound(scopeKey, from)) return;
  useInboxStore.getState().recordSyncMeta(scopeMetaKey(scopeKey), { cursor: upTo });
}
const rewound = (scopeKey: string, from: number): boolean => (useInboxStore.getState().syncMeta[scopeMetaKey(scopeKey)]?.cursor ?? from) < from;

// synclog_apply telemetry (E6/E10 acceptance signal): the direct-vs-refetch
// tally, flushed at most once a minute while there is something to report and
// when the tab hides. Only the sync host applies pages, so followers emit none.
let applyTally = { direct: 0, refetch: 0 };
let flushTimer: ReturnType<typeof setTimeout> | null = null;
function flushApplyTally(): void {
  flushTimer = null;
  const { direct, refetch } = applyTally;
  if (!direct && !refetch) return;
  applyTally = { direct: 0, refetch: 0 };
  track("synclog_apply", { direct, refetch, ratio: direct / (direct + refetch) });
}
function tallyApply(direct: number, refetch: number): void {
  applyTally.direct += direct;
  applyTally.refetch += refetch;
  if (!flushTimer) flushTimer = setTimeout(flushApplyTally, 60_000);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushApplyTally();
  });
}

type ScopeHead = { scope_key: string; position: number; floor: number };

// Resync: the log can no longer prove the gap behind this scope's cursor (or
// it never had one and the legacy bridge cannot cover the away window). Drop
// the cursor and every crawl watermark the scope owns, so the next crawl is a
// FULL backfill, then restamp at head.
function resetScopeForResync(head: ScopeHead): void {
  const metaKey = scopeMetaKey(head.scope_key);
  const s = useInboxStore.getState();
  s.clearSyncMeta(metaKey);
  s.clearCrawlMetaForScope(head.scope_key);
  // The team feed cache only grows and learns of removals (a member who
  // left) from this scope's rows alone; past retention the log cannot say
  // which rows should have gone, so the cache goes and refills.
  if (head.scope_key.startsWith("team:")) s.dropTeamFeedCache(head.scope_key.slice(5));
  s.recordSyncMeta(metaKey, { cursor: head.position });
  // Every write acknowledged at or below the head has landed in the floor
  // the recut cursor stands on; a lock still holding one would re-assert its
  // value over the floor's rows (found by the multi-window simulation).
  s.retireAckedPending(head.scope_key, head.position);
  // The one-shot floors stand on the cursor that was just moved: recut them
  // (after the restamp, so the recut query is above the new cursor).
  s.bumpSyncLogFloorEpoch();
}

// Catch one scope up to its head. Cold scope: stamp the cursor at the head we
// were handed — the past is owned by the snapshot floors and cold backfill
// (design D9), the future by the log from this position. Retention passed the
// cursor: resync (resetScopeForResync). Returns whether the log was replayed
// all the way to the head: a cursor stamped or reset there replayed nothing,
// and a page that says nothing (a signed-out answer looks the same) proves
// nothing.
export async function catchUpScope(
  convex: any,
  head: ScopeHead,
  purgedTeams: Set<string>,
): Promise<boolean> {
  const store = useInboxStore.getState();
  const metaKey = scopeMetaKey(head.scope_key);
  const meta = store.syncMeta[metaKey];
  const resetForResync = () => resetScopeForResync(head);

  if (meta?.cursor === undefined) {
    store.recordSyncMeta(metaKey, { cursor: head.position });
    return false;
  }
  if (head.floor > meta.cursor) {
    // Retention passed our cursor while we were away: the log can no longer
    // prove the gap, so fall back to the cold-backfill contract.
    resetForResync();
    return false;
  }
  let from = meta.cursor;
  for (let page = 0; page < MAX_RANGE_PAGES && from < head.position; page++) {
    // Cargo opt-in rides the range call (this client applies patches);
    // localStorage SYNCLOG_CARGO_OFF is the client-side kill switch.
    const res: any = await queryRange(convex, {
      scope_key: head.scope_key,
      from,
      limit: RANGE_LIMIT,
    });
    if (!res) return false;
    if (res.authorized === false) {
      // Membership revoked and we raced the scope_removed action (or it was
      // already retention-pruned): treat as scope drop, not a retryable error.
      if (head.scope_key.startsWith("team:")) {
        const teamId = head.scope_key.slice(5);
        store.purgeTeamScopeRows(teamId);
        store.clearSyncMeta(metaKey);
        purgedTeams.add(teamId);
      }
      return false;
    }
    if (res.resync) {
      resetForResync();
      return false;
    }
    if (res.actions?.length) {
      await applyLogPage(convex, head.scope_key, res.actions, from, res.nextFrom, purgedTeams);
    } else if (typeof res.nextFrom === "number" && res.nextFrom > from) {
      advanceScope(head.scope_key, from, res.nextFrom);
    } else if (!res.hasMore) {
      // Empty range below a moving head (coalescing moved rows past us):
      // nothing left to apply — the head subscription will wake us again.
      return false;
    }
    if (rewound(head.scope_key, from)) return false;
    from = Math.max(from, typeof res.nextFrom === "number" ? res.nextFrom : from);
    if (!res.hasMore) return true;
  }
  return from >= head.position; // false: the page cap stopped it, and the next run resumes
}

// One-time upgrade bridge: drain the legacy getChangesSince feed from its
// persisted cursor, so hard deletes and kills from the away window reach a warm
// cache exactly once. Returns whether the drain COMPLETED (no legacy cursor, or
// reached !hasMore). The caller — never this function — drops the legacy
// cursor, and only after the scope cursors are stamped: clearing here would
// leave a crash window (tab closes between clear and stamp) where the next run
// has neither cursor and cold-stamps past the away window's deletes. An
// incomplete drain (failed query, page cap) keeps the advanced cursor and
// resumes next run. The legacy query stays deployed for old bundles regardless.
async function drainLegacyBridge(convex: any): Promise<boolean> {
  const store = useInboxStore.getState();
  const legacy = store.syncMeta[LEGACY_META_KEY];
  if (!legacy?.cursor) return true;
  let since = Math.max(0, legacy.cursor - LEGACY_OVERLAP_MS);
  try {
    for (let page = 0; page < LEGACY_MAX_PAGES; page++) {
      const res: any = await convex.query(api.changeFeed.getChangesSince, {
        since,
        limit: LEGACY_FEED_LIMIT,
        _probe: Date.now(),
      });
      if (!res) return false; // retry next run from the checkpointed cursor
      if (res.changes?.length) {
        await applyEntityIds(convex, planFeedApply(res.changes));
      }
      if (typeof res.nextSince === "number" && res.nextSince > since) {
        useInboxStore.getState().recordSyncMeta(LEGACY_META_KEY, { cursor: res.nextSince });
        since = res.nextSince;
      }
      if (!res.hasMore) return true;
    }
  } catch (e) {
    // An incomplete drain is this function's ordinary contract (the caller
    // keeps the legacy cursor); a throw here must not escape past the scope
    // loop and hold every floor closed (review).
    console.warn("[syncLog] legacy bridge drain failed", e);
    return false;
  }
  return false; // page cap hit with more remaining — resume next run
}

/**
 * One pass over every scope. Returns whether the person's own scope was
 * replayed to its head: every change to a session in their inbox, a co-owned
 * one included, is logged there. A team scope that fails or falls short says
 * nothing about the inbox.
 */
export async function catchUp(convex: any): Promise<boolean> {
  const runStart = Date.now();
  const store = useInboxStore.getState();
  // Heads FIRST, bridge second: the bridge then drains to "now", past every
  // captured head, so a cold cursor stamped at a captured head leaves no window
  // between the drained watermark and the stamp (review C10). Writes after the
  // capture have higher positions and are replayed by the log next run.
  const res: any = await convex.query(api.syncLog.getHeads, {});
  if (!res) return false;
  const heads: ScopeHead[] = res.heads ?? [];
  const legacyCursor = store.syncMeta[LEGACY_META_KEY]?.cursor;
  const hadLegacy = !!legacyCursor;
  // Too old to drain in a run: every scope resyncs instead, including one an
  // earlier partial run stamped, since the gap behind it was never proven. It
  // stands in for the drain only when there are scopes to resync; an auth blip
  // ({heads: []}) keeps the legacy cursor for the next run.
  const legacyStale = hadLegacy && runStart - legacyCursor > LEGACY_BRIDGE_MAX_AGE_MS;
  const drainComplete = legacyStale ? heads.length > 0 : await drainLegacyBridge(convex);
  // Sequential by design: one serialized apply pipeline (design D7), so a stale
  // stage-two fetch can never land after a fresher one. `purgedTeams` fences a
  // scope revoked mid-run — its stale head must not restamp the cursor the
  // purge just dropped.
  const purgedTeams = new Set<string>();
  // Publish how far behind each scope is BEFORE replaying, so the header pill
  // can show a real catch-up (cursor < head) and nothing else on a warm cache.
  // A cold scope (no cursor) stamps at head and is therefore never "behind".
  for (const head of heads) {
    const cursor = store.syncMeta[scopeMetaKey(head.scope_key)]?.cursor;
    store.setSyncLogLag(head.scope_key, cursor === undefined || legacyStale ? 0 : Math.max(0, head.position - cursor));
  }
  // Each scope is isolated (review): one scope whose replay fails every run
  // (a range page the server cannot serve, a poisoned byIds row) must not stop
  // the others from replaying, and must not hold every floor closed. Its own
  // cursor stays safe either way — a cold scope records its cursor
  // synchronously before any await, and a warm scope keeps its older, lower
  // cursor — so the scope is stamped whenever it has a cursor after its turn.
  let inboxReplayed = false;
  for (const head of heads) {
    if (head.scope_key.startsWith("team:") && purgedTeams.has(head.scope_key.slice(5))) continue;
    try {
      if (legacyStale) resetScopeForResync(head);
      else {
        const replayed = await catchUpScope(convex, head, purgedTeams);
        if (head.scope_key.startsWith("user:")) inboxReplayed = replayed && drainComplete;
      }
    } catch (e) {
      console.warn("[syncLog] scope catch-up failed", head.scope_key, e);
    } finally {
      // A failed scope must not leave the pill lit forever; the next wake retries.
      useInboxStore.getState().setSyncLogLag(head.scope_key, 0);
    }
    // The scope's cursor is stamped at a captured head: from here a bootstrap
    // floor on it (useBootstrapCollection) can be cut without a hole — a write
    // that commits after the floor's query has a position above the cursor
    // and is replayed; one before it is in the floor. A revoked scope has no
    // cursor (the purge dropped it) and is not stamped.
    const s = useInboxStore.getState();
    if (s.syncMeta[scopeMetaKey(head.scope_key)]?.cursor !== undefined) s.stampSyncLogScope(head.scope_key);
  }
  // Heads-absence sweep (design D5 backstop): a persisted team cursor whose
  // scope getHeads no longer lists is a revoked membership whose scope_removed
  // action we never saw (e.g. retention-pruned while this client was away).
  // getHeads always lists every CURRENT membership, so absence is revocation.
  // Guarded on a non-empty heads response — an auth blip returns {heads: []}
  // and must not purge everything.
  if (heads.length > 0) {
    const present = new Set(heads.map((h) => h.scope_key));
    const s2 = useInboxStore.getState();
    for (const key of Object.keys(s2.syncMeta)) {
      if (!key.startsWith("synclog:v1:team:")) continue;
      const scopeKey = key.slice("synclog:v1:".length);
      if (present.has(scopeKey)) continue;
      const teamId = scopeKey.slice(5);
      s2.purgeTeamScopeRows(teamId);
      s2.clearSyncMeta(key);
      s2.clearCrawlMetaForScope(scopeKey);
    }
  }
  // The legacy cursor may be dropped only once BOTH are true: the drain
  // reached the end, and every scope cursor for this run is stamped (the loop
  // above). Until then the checkpointed legacy cursor is the recovery path.
  if (hadLegacy && drainComplete) {
    useInboxStore.getState().clearSyncMeta(LEGACY_META_KEY);
  }
  await shadowCompare(convex, runStart);
  return inboxReplayed;
}

// Directional shadow comparator (design D11, dev only): assert the log path is a
// SUPERSET of the legacy feed over the same window — an id the old feed reports
// that the log path neither applied this run nor already holds is a log gap.
// Conversations are whitelisted (the churn exemption makes their counter-only
// divergence expected). Flag-gated; old-feed noise cannot mask log gaps because
// the check only fires one way.
let shadowApplied: Set<string> | null = null;
function noteShadowApplied(keys: Iterable<string>): void {
  if (shadowApplied) for (const k of keys) shadowApplied.add(k);
}
function shadowEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("SYNCLOG_SHADOW") === "1";
  } catch {
    return false;
  }
}
/**
 * Sim seam: the cargo latch, the apply tally and its flush timer, and the
 * shadow set belong to one window. get() snapshots them (collections copied,
 * so the snapshot is detached), set() loads a snapshot back, fresh() is what
 * a window that never ran starts from.
 */
export function __changeFeedSimSlots() {
  type Slots = {
    cargoSupported: boolean;
    applyTally: { direct: number; refetch: number };
    flushTimer: ReturnType<typeof setTimeout> | null;
    shadowApplied: Set<string> | null;
  };
  return {
    fresh: (): Slots => ({ cargoSupported: true, applyTally: { direct: 0, refetch: 0 }, flushTimer: null, shadowApplied: null }),
    get: (): Slots => ({
      cargoSupported,
      applyTally: { ...applyTally },
      flushTimer,
      shadowApplied: shadowApplied && new Set(shadowApplied),
    }),
    set: (s: Slots): void => {
      cargoSupported = s.cargoSupported;
      applyTally = { ...s.applyTally };
      flushTimer = s.flushTimer;
      shadowApplied = s.shadowApplied && new Set(s.shadowApplied);
    },
  };
}

async function shadowCompare(convex: any, runStart: number): Promise<void> {
  if (!shadowEnabled()) {
    shadowApplied = null;
    return;
  }
  const applied = shadowApplied ?? new Set<string>();
  shadowApplied = new Set(); // window resets each run
  try {
    const res: any = await convex.query(api.changeFeed.getChangesSince, {
      since: runStart - 60_000,
      limit: 1000,
      _probe: Date.now(),
    });
    const store = useInboxStore.getState() as any;
    const gaps: string[] = [];
    for (const c of res?.changes ?? []) {
      if (c.entity_type === "conversations") continue; // churn-exempt by design
      const coll = ENTITY_COLLECTION[c.entity_type];
      if (!coll) continue;
      const key = `${coll}:${c.entity_id}`;
      const held = store[coll]?.[c.entity_id] !== undefined;
      if (!applied.has(key) && (c.op === "upsert") === !held) gaps.push(`${c.op} ${key}`);
    }
    if (gaps.length) console.warn("[synclog:shadow] legacy feed ids the log path lacks:", gaps);
    else console.info("[synclog:shadow] superset check clean");
  } catch {
    // comparator is best-effort; never let it affect the applier
  }
}

/**
 * One catch-up at a time for a client: a wake that arrives mid-run queues
 * exactly one follow-up. The hook and the multiplayer simulator's windows
 * both drive catch-up through this. `onSettled` runs after each pass, before
 * a queued follow-up starts.
 */
export function createCatchUpRunner(
  convex: any,
  opts: { onError?: (e: unknown) => void; onSettled?: () => void } = {},
): () => void {
  let running = false;
  let rerun = false;
  const run = () => {
    if (running) {
      // A wake arrived mid-run (e.g. our own catch-up's writes bumped a head).
      // Queue exactly one follow-up so nothing is dropped.
      rerun = true;
      return;
    }
    running = true;
    // The digest compare reads both: a range replay is in flight, and when the
    // last one to replay the whole inbox scope began.
    const release = beginSyncInflight("range");
    let replayed = false;
    catchUp(convex)
      .then((all) => {
        replayed = all;
      })
      .catch(opts.onError ?? ((e) => console.warn("[syncLog] catch-up failed", e)))
      .finally(() => {
        release(replayed);
        running = false;
        opts.onSettled?.();
        if (rerun) {
          rerun = false;
          run();
        }
      });
  };
  return run;
}

export function useSyncChangeFeed(): void {
  const convex = useConvex();
  const hydrated = useInboxStore((s) => s.clientStateInitialized);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const run = useMemo(() => createCatchUpRunner(convex), [convex]);

  const scheduleRun = useCallback(() => {
    if (debounceRef.current) return;
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      run();
    }, HEADS_DEBOUNCE_MS);
  }, [run]);

  // The wake signal: a tiny heads subscription. Payload is per-scope positions
  // only; the churn exemption keeps its invalidation rate at semantic-write
  // rate. Never a correctness dependency — any run replays exactly from the
  // persisted cursors.
  const { data: headsData } = useQueryNoThrow(api.syncLog.getHeads, hydrated ? {} : "skip");

  // eslint-disable-next-line no-restricted-syntax -- self-managed wake/interval catch-up
  useEffect(() => {
    if (!hydrated || headsData === undefined) return;
    scheduleRun();
  }, [hydrated, headsData, scheduleRun]);

  // eslint-disable-next-line no-restricted-syntax
  useEffect(() => {
    if (!hydrated) return;
    run();
    const id = setInterval(run, TICK_MS);
    // Wake events — a backgrounded/frozen client catches up the moment the
    // user returns. `document` is web-only; the syncWake bus below is the
    // platform-neutral source (AppState "active" on mobile, wired by
    // StoreSyncBridge), so an iOS resume replays the cursors too.
    const doc = typeof document !== "undefined" ? document : undefined;
    const win = typeof window !== "undefined" ? window : undefined;
    const onVisible = () => {
      if (doc?.visibilityState === "visible") run();
    };
    doc?.addEventListener?.("visibilitychange", onVisible);
    win?.addEventListener?.("focus", run);
    win?.addEventListener?.("online", run);
    const offWake = onSyncWake(run);
    return () => {
      clearInterval(id);
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      offWake();
      doc?.removeEventListener?.("visibilitychange", onVisible);
      win?.removeEventListener?.("focus", run);
      win?.removeEventListener?.("online", run);
    };
  }, [hydrated, run]);
}
