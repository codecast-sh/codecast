import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useClockedQuery } from "./useClockedQuery";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { collectionRowValidator } from "../store/clientSyncRegistry";
import { useConvexSync } from "./useConvexSync";
import { countLogMissedRows, crawlResetsFor, runReconcileCrawl, syncMetaKey } from "./reconcileCrawl";
import { useBootstrapCollection } from "./useBootstrapCollection";
import { useWorkspaceCollection } from "./useWorkspaceCollection";
import { track } from "../lib/analytics";
import { useWorkspaceArgs, useFeederWorkspace, type WorkspaceArgs } from "./useWorkspaceArgs";
import { useSyncCollection } from "./useSyncCollection";
import { useIsSyncHost } from "./useSyncRole";
import { isConvexId } from "../lib/entityLinks";
import { pinDetailRows, taskCommentsRow, taskThreadStale, type TaskCommentsRow } from "../lib/detailRows";
import { useServerAuthState } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";
import { TASK_THREADS_PER_CALL } from "./changeFeedFetch";

const api = _api as any;

// Full reconcile crawl — pages through EVERY task in the workspace so the store
// is complete, not just the live channel's most-recent window. Each page is a
// one-shot `convex.query()` (the same primitive the docs reconcile uses), NOT a
// live subscription, so it never recreates the per-page subscription storm.
// We request a large page; the WS transport may return fewer rows per response
// (byte budget) and just hands back a continueCursor — pagination is driven by
// the server's `isDone`, so the crawl always reaches the true end regardless.
const RECONCILE_PAGE_SIZE = 1000;
const RECONCILE_PAGE_DELAY_MS = 5; // minimal pacing — cold backfill should be fast, not polite
// Demoted safety net (docs/architecture/sync-log-migration.md D9/D12): the sync
// log is the catch-up correctness path now; this crawl remains the COLD BACKFILL
// (first run per workspace, scope_added bootstrap, retention resync) and a 24h
// re-verification whose observed healing rate is the removal signal. The healed
// counter in reconcileCrawl logs rows the crawl changed that the log had missed —
// two weeks of zeros in prod is the condition for deleting the periodic schedule.
const RECONCILE_THROTTLE_MS = 24 * 60 * 60 * 1000;

/**
 * Core task sync — pulls tasks for the workspace into the store.
 * Shared between web and mobile. Filtering happens client-side.
 *
 * The list query is a one-shot bootstrap floor (sync-log-cargo E8); the sync
 * log's cargo carries every later change directly into the store.
 *
 * The live "activeSession" overlay is fetched as a separate small query so
 * that daemon heartbeats (which churn managed_sessions every ~30s) don't
 * invalidate the multi-MB task payload.
 */
/** `next` with each entry that is value-equal to `prev`'s kept at its old
 *  reference; `prev` itself when no entry was added, dropped or changed. */
export function keepEqualEntries<V>(prev: Record<string, V> | null | undefined, next: Record<string, V>): Record<string, V> {
  if (!prev) return next;
  let changed = Object.keys(prev).length !== Object.keys(next).length;
  const out: Record<string, V> = {};
  for (const id in next) {
    const old = Object.prototype.hasOwnProperty.call(prev, id) ? prev[id] : undefined;
    const kept = old !== undefined && JSON.stringify(old) === JSON.stringify(next[id]) ? old : next[id];
    if (kept !== old) changed = true;
    out[id] = kept;
  }
  return changed ? out : prev;
}

// One-shot badge fetch batch size — bounded by webTaskOrigins' server-side cap.
const ORIGIN_BADGE_CHUNK = 150;

/** How far behind the working agents may run where no task page is open: every heartbeat and message of any running
 *  session re-runs their query, mostly to the same answer (2027-01-01: 160 runs and 40 s of database time a minute). */
export const ACTIVE_AGENTS_EVERY_MS = 20_000;

/** The same on a page that draws the task list. */
export const TASK_PAGE_AGENTS_EVERY_MS = 5_000;

/** `activeEvery`: how often the working agents are read. */
export function useSyncTasksWithArgs(wsArgs: WorkspaceArgs, { activeEvery = TASK_PAGE_AGENTS_EVERY_MS }: { activeEvery?: number } = {}) {
  const syncTable = useInboxStore((s) => s.syncTable);
  const convex = useConvex();

  // Dormant origin badges — "who · when" on a task row's session pill when no
  // live session covers it. Fetched ONE-SHOT per conversation id (a dormant
  // session's badge data doesn't change; live rows ride webActiveSessions), so
  // the task list never subscribes to conversation churn — reading conversations
  // inside webList made every message re-run the multi-MB query (isolate memory
  // churn + "too many system operations" timeouts). See tasks.webTaskOrigins.
  const requestedOrigins = useRef<Set<string>>(new Set());
  const fetchOriginBadges = useCallback((rows: any[]) => {
    const have = useInboxStore.getState().taskOriginBadges;
    const need: string[] = [];
    for (const t of rows) {
      const id = t?.created_from_conversation ?? t?.conversation_ids?.[0];
      if (id && !have[id] && !requestedOrigins.current.has(id)) {
        requestedOrigins.current.add(id);
        need.push(id);
      }
    }
    for (let i = 0; i < need.length; i += ORIGIN_BADGE_CHUNK) {
      const chunk = need.slice(i, i + ORIGIN_BADGE_CHUNK);
      convex.query(api.tasks.webTaskOrigins, { conversation_ids: chunk })
        .then((map: any) => {
          if (map && Object.keys(map).length) {
            useInboxStore.setState((s: any) => ({ taskOriginBadges: { ...s.taskOriginBadges, ...map } }));
          }
        })
        // On failure, allow a retry on the next sync tick. Ids the server
        // omitted (inaccessible/gone) stay in requestedOrigins — no refetch loop.
        .catch(() => { for (const id of chunk) requestedOrigins.current.delete(id); });
    }
  }, [convex]);
  // Gate the watermark reads on hydration so the cursor/backfill we resume from is
  // the restored one, not an empty map mid-hydration (which would re-snapshot +
  // re-crawl unnecessarily). syncMeta is on the critical hydration path.
  const hydrated = useInboxStore((s) => s.clientStateInitialized);

  const wsKey = wsArgs === "skip" ? "skip" : JSON.stringify(wsArgs);
  const metaKey = syncMetaKey("tasks", wsKey); // shared key — live channel + crawl must match

  // BOOTSTRAP FLOOR (sync-log-cargo E8): webList runs ONCE per workspace per
  // page session as a one-shot — the 300 most-recent rows PLUS every task
  // assigned to you (the completeness floor a cold cache needs; never seeded
  // from a watermark, see the "3 of my 5 tasks" pitfall). It is no longer a
  // live subscription: Convex re-pushes a subscription's whole result on any
  // change, so every edit re-shipped the window to every client. Steady-state
  // freshness rides the sync log — patches apply directly, assignee changes are
  // scope moves — and the 24h crawl below stays as the safety net.
  const { ready } = useBootstrapCollection(
    "tasks",
    api.tasks.webList,
    wsArgs === "skip" ? "skip" : { ...(wsArgs as object), include_derived: true },
    { select: (r: any) => r?.items ?? r, liveLoadingScope: "tasks", onRows: fetchOriginBadges },
  );

  const activeMap = useClockedQuery(api.tasks.webActiveSessions, wsArgs === "skip" ? "skip" : {}, { every: activeEvery }).data;

  // Active sessions stored separately — lightweight update, no task resync.
  // Each push is a fresh decode of the whole map: keep every entry that did
  // not change at its old reference and write nothing when none did, so a
  // task row's agent pill wakes only when its own agent changes.
  useConvexSync(activeMap, useCallback((data: any) => {
    if (!data) return;
    const prev = useInboxStore.getState().taskActiveSessions;
    const next = keepEqualEntries(prev, data);
    if (next !== prev) useInboxStore.setState({ taskActiveSessions: next });
  }, []));

  // Origin badges for rows that arrive through the sync log (they never pass a
  // list callback): whenever the applier lands cargo, sweep the workspace's
  // task rows (through the enumeration chokepoint) for missing badges and
  // fetch them one-shot. Membership-only reactivity — badge data is stable.
  const applied = useInboxStore((s) => s.syncLogApplyStats.direct + s.syncLogApplyStats.refetch);
  const workspaceTasks = useWorkspaceCollection<any>("tasks", null);
  useEffect(() => {
    if (wsArgs === "skip") return;
    fetchOriginBadges(workspaceTasks);
  }, [applied, workspaceTasks, fetchOriginBadges, wsArgs === "skip"]);

  // RECONCILE: page through webListPaginated to backfill everything beyond the
  // live channel's most-recent window. The FIRST crawl per workspace is a full
  // backfill (cold cache, no watermark); every crawl after passes `since` = the
  // persisted watermark, so it pages only CHANGED rows — a handful, not all 4,529.
  // Every page is an additive delta overlay (isDelta in SYNC_REGISTRY) — never
  // prunes — so a short/truncated crawl can't gut the cache. Deletions arrive as
  // status="dropped" deltas hidden by read-time filters. The durable throttle
  // (syncMeta.backfilledAt, set on completion) means a fresh launch within the
  // window skips the crawl entirely and serves from the hydrated IDB cache.
  // Shared with the docs crawl via runReconcileCrawl — see reconcileCrawl.ts.
  const [reconcileNonce, setReconcileNonce] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setReconcileNonce((n) => n + 1), RECONCILE_THROTTLE_MS);
    return () => clearInterval(id);
  }, []);
  // A resync cleared this watermark: relaunch, so the full backfill it asked
  // for runs now instead of at the next interval tick.
  const crawlReset = useInboxStore((s) => crawlResetsFor(s, metaKey));
  // The crawl is a global feeder (it fills the whole workspace's tasks and
  // stamps syncMeta), so only the sync host runs it, like the bootstrap floor
  // above; a follower takes the rows from the host's replication stream.
  const isSyncHost = useIsSyncHost();
  useEffect(() => {
    if (!hydrated || !isSyncHost || wsArgs === "skip") return; // resume from the restored watermark, not an empty one
    // Incremental top-up only AFTER a full backfill exists for this workspace.
    // Before that, `since` stays undefined so the first pass loads everything.
    const meta = useInboxStore.getState().syncMeta[metaKey];
    const crawlSince = meta?.backfilledAt ? meta.cursor : undefined;
    const healedRef = { count: 0 };
    runReconcileCrawl({
      namespace: "tasks",
      wsKey,
      throttleMs: RECONCILE_THROTTLE_MS,
      pageDelayMs: RECONCILE_PAGE_DELAY_MS,
      maxPages: 4000,
      fetchPage: async (cursor) => {
        const page = await convex.query(api.tasks.webListPaginated, {
          ...(wsArgs as object),
          include_derived: true,
          ...(crawlSince !== undefined ? { since: crawlSince } : {}),
          paginationOpts: { numItems: RECONCILE_PAGE_SIZE, cursor },
        });
        return { rows: page.page ?? [], isDone: page.isDone, continueCursor: page.continueCursor };
      },
      onPage: (rows) => {
        if (crawlSince !== undefined) healedRef.count += countLogMissedRows(useInboxStore.getState().tasks, rows);
        // An authorized crawl returning a row proves it is visible again — lift
        // any exclude (feed prune, team-revocation purge) before the delta
        // merge, or the engine drops the row forever (excludes only retire on
        // snapshot omission, which delta channels never produce). This is what
        // makes a team REJOIN heal (review C7).
        useInboxStore.getState().clearFeedExcludes("tasks", rows.map((r: any) => String(r._id)));
        syncTable("tasks", rows, { isDelta: true });
        fetchOriginBadges(rows);
      },
      onComplete: () => {
        // Every crawled row already landed through onPage (each flush hands
        // over its whole buffer before onComplete runs), so the full set is
        // not overlaid again: that applied a cold backfill twice, and could
        // lay the crawl's copy over a newer live push or re-admit a row an
        // exclude dropped mid-crawl.
        // Removal-condition metric (sync-log-migration.md D11/D12): rows an
        // incremental safety-net crawl healed = rows the sync log missed.
        // Emitted on EVERY completed incremental crawl, zeros included — the
        // removal condition is "two weeks of zeros", and absence of nonzero
        // events is indistinguishable from the crawl not running.
        if (crawlSince !== undefined) {
          track("synclog_crawl_healed", { namespace: "tasks", count: healedRef.count });
          console.info(`[synclog] tasks safety-net crawl healed ${healedRef.count} row(s)`);
          healedRef.count = 0;
        }
      },
    });
  }, [convex, wsKey, reconcileNonce, hydrated, isSyncHost, crawlReset]); // eslint-disable-line react-hooks/exhaustive-deps

  return { ready };
}

/**
 * Web wrapper — pulls workspace args from clientState.
 */
export function useSyncTasks() {
  return useSyncTasksWithArgs(useWorkspaceArgs());
}

/**
 * Per-view feeder: tasks in a workspace that is not the active one, one
 * project's (a project page opened from another workspace: its Line tab reads
 * the project's causes there) or, with no project, the workspace's own window
 * (the line app reading the workspace its address names). The workspace feeder
 * above covers the active workspace, so this one subscribes only when
 * `workspace` names another.
 */
export function useSyncProjectTasks(projectId: string | null | undefined, workspace: string | null | undefined, enabled = true) {
  const { args } = useFeederWorkspace(workspace);
  const teamId = args === "skip" ? "skip" : args.team_id ?? "";
  const queryArgs = useMemo(
    () => (!enabled || !workspace || teamId === "skip" ? "skip" : { ...(teamId ? { team_id: teamId, workspace: "team" } : { workspace: "personal" }), ...(projectId ? { project_id: projectId } : {}), include_derived: true }),
    [enabled, projectId, workspace, teamId],
  );
  return useSyncCollection("tasks", api.tasks.webList, queryArgs as any, { select: selectTaskItems });
}
const selectTaskItems = (r: any) => r?.items ?? r;

/** The tasks pulled from one call (tasks.from_call), wherever each is filed:
 *  a private call's land in the viewer's Personal workspace, which the active
 *  workspace's feeder does not reach from a team. */
export function useSyncCallTasks(callId: string | null | undefined) {
  const args = useMemo(() => (callId && isConvexId(callId) ? { from_call: callId, include_derived: true } : "skip"), [callId]);
  return useSyncCollection("tasks", api.tasks.webList, args as any, { select: selectTaskItems });
}

/**
 * Cross-team mention index for tasks — pulls a minimal-field snapshot of
 * every task in every team the user belongs to, plus their personal tasks.
 * Lives in `store.mentionIndex.tasks` so it doesn't fight the active-team
 * `store.tasks` collection that page views render.
 */
export function useSyncMentionTasks() {
  const syncMentionIndex = useInboxStore((s) => s.syncMentionIndex);
  const result = useQueryNoThrow(api.tasks.webMentionList, { workspace: "all" } as any).data;

  useConvexSync(result, useCallback((data: any) => {
    syncMentionIndex("tasks", data?.items ?? []);
  }, [syncMentionIndex]));
}

/** Store one task detail row (taskMining.webGetTaskDetail shape: the task plus
 *  its comments). Shared by the detail feeder below and the Threads inbox,
 *  whose payload carries the same rows for every task thread on the page.
 *  The task lands thin in `tasks` and its thread in `taskComments`
 *  (lib/detailRows): this is one of the surfaces that opens a thread, so it
 *  writes the row whether or not the store held one. */
export function ingestTaskDetail(d: any, opts?: { partialComments?: boolean }): void {
  // Only persist genuine tasks. The detail route can be loaded with a foreign
  // id (/tasks/<conversationId>); storing whatever comes back plants a phantom
  // task in the never-pruned cache (see validRow in clientSyncRegistry).
  // Key by the record's OWN _id, never the URL param: canonical task links
  // use short ids (/tasks/ct-123), and syncRecord(key=short_id) would store a
  // second copy of the row under that key — the never-pruned duplicate then
  // double-counts in subtaskProgressOf / taskFamilyIndex.
  if (!d || !collectionRowValidator("tasks")!(d)) return;
  const { subtasks, graph_tasks, comments, ...rest } = d as any;
  const id = String(rest._id);
  const store = useInboxStore.getState();
  if (Array.isArray(comments)) {
    const prev = (store.taskComments as Record<string, TaskCommentsRow>)[id];
    let thread = taskCommentsRow({ ...rest, comments }, prev, Date.now())!;
    if (opts?.partialComments) {
      // A PARTIAL comment set (threads.listMine ships the newest 50) must
      // never shrink a fuller local list: the task page renders the same
      // thread, and a truncating merge would drop its older history until the
      // next detail push. A partial set is not the thread as of the task's
      // last comment either, so it keeps the stamp it had (none: unread).
      const incoming = new Set(comments.map((c: any) => String(c._id)));
      const keep = (prev?.comments ?? []).filter((c: any) => !incoming.has(String(c._id)));
      thread = {
        ...thread,
        as_of: prev?.as_of ?? 0,
        comments: keep.length ? [...keep, ...comments].sort((a: any, b: any) => a.created_at - b.created_at) : comments,
      };
    }
    store.syncTable("taskComments", [thread]);
    // A complete set is also the count a list shows; a partial one is not.
    if (!opts?.partialComments) rest.comment_count = comments.length;
  }
  store.syncRecord("tasks", id, rest);
  // The detail ships the task's direct children (taskMining.directSubtasks)
  // so a surface without the list feeder draws the same checklist, and the
  // tasks its graph names (lib/taskGraph graphNeighbors) so Blocked by reads
  // their live state. Each joins the one tasks collection, merged over any
  // row the list already holds so its enriched fields survive.
  const linked = [...(Array.isArray(subtasks) ? subtasks : []), ...(Array.isArray(graph_tasks) ? graph_tasks : [])];
  if (linked.length) {
    const tasks = useInboxStore.getState().tasks as Record<string, any>;
    for (const child of linked) {
      if (!child || !collectionRowValidator("tasks")!(child)) continue;
      const prev = tasks[String(child._id)];
      useInboxStore.getState().syncRecord("tasks", String(child._id), prev ? { ...prev, ...child } : child);
    }
  }
}

export function useSyncTaskDetail(id?: string) {
  const data = useQueryNoThrow(
    api.taskMining.webGetTaskDetail,
    id ? { id: id as any } : "skip"
  ).data;

  useConvexSync(data, ingestTaskDetail);

  return data;
}

const NO_COMMENTS: any[] = [];

/** A task's comment thread from the store, oldest first as the server sent
 *  it; empty until a surface has opened the task (useSyncTaskDetail, the
 *  Threads inbox, useSyncTaskThreads). The array keeps its identity until the
 *  thread changes. A mounted reader has the thread on screen, so it holds it
 *  against the collection's cap (lib/detailRows pinDetailRows). */
export function useTaskComments(taskId: string | null | undefined): any[] {
  useWatchEffect(() => (taskId ? pinDetailRows("taskComments", [taskId]) : undefined), [taskId]);
  return useInboxStore((s) => (taskId ? (s.taskComments as Record<string, TaskCommentsRow>)[taskId]?.comments : undefined)) ?? NO_COMMENTS;
}

// What this window has asked the server for, keyed by the signed-in person
// and the task: another account's answers say nothing about this one's.
//   threadsInFlight: a read is out for the thread as of this comment stamp.
//   threadsLeftOut: the server, answering this person, left the task out
//     (dropped, no longer theirs). Not asked for again until its row says its
//     comments moved, or the retry window passes: a wrong "left out" (an
//     answer from a moment the server did not know the caller) must not be
//     permanent.
const threadsInFlight = new Map<string, number>();
const threadsLeftOut = new Map<string, { stamp: number; at: number }>();
const LEFT_OUT_RETRY_MS = 10 * 60 * 1000;
const THREAD_CALLS_AT_ONCE = 4;

/** Test seam. */
export function resetTaskThreadReads(): void {
  threadsInFlight.clear();
  threadsLeftOut.clear();
}

/**
 * Feeder for a surface that reads many tasks' threads at once (the line's
 * problem list reads each problem's notes for its status): one-shot reads of
 * the threads the store lacks, or holds from before the task's newest
 * comment, written to `taskComments`. The answers land together, so the
 * surface recomputes once. Once a thread is held the store keeps it current
 * from every push that carries the thread (inboxStore DETAIL_SPLITS): the
 * sync log's webGetByIds refetch when a comment moves the row's
 * last_comment_at, never a list row, which sends only comment_count. This
 * reads again only for a window that refetch never reaches (a follower whose
 * host does not hold the thread).
 *
 * It reads only as a caller the server has confirmed, like every feeder
 * (useServerAuthSettled): the line boots from cached rows before the socket
 * has an identity, and tasks.webGetByIds answers a stranger with no rows,
 * which is not "these tasks have no thread". The threads it reads are on
 * screen, so it holds them against the collection's cap.
 */
export function useSyncTaskThreads(tasks: ReadonlyArray<{ _id: string; last_comment_at?: number | null }>, enabled = true): void {
  const convex = useConvex();
  const threads = useInboxStore((s) => s.taskComments) as Record<string, TaskCommentsRow>;
  const principal = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : ""));
  const auth = useServerAuthState();
  const confirmed = auth.settled && !auth.identityLost;
  // Read when an answer lands: the socket may have lost its identity while the read was out.
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;

  useWatchEffect(() => (enabled ? pinDetailRows("taskComments", tasks.map((t) => String(t._id))) : undefined), [tasks, enabled]);

  useWatchEffect(() => {
    if (!enabled || !confirmed) return;
    const now = Date.now();
    const need: Array<{ id: string; key: string; stamp: number }> = [];
    for (const t of tasks) {
      const id = String(t._id);
      if (!isConvexId(id) || !taskThreadStale(t, threads[id])) continue;
      const key = `${principal}:${id}`;
      const stamp = t.last_comment_at ?? 0;
      if (threadsInFlight.get(key) === stamp) continue;
      const leftOut = threadsLeftOut.get(key);
      if (leftOut && leftOut.stamp === stamp && now - leftOut.at < LEFT_OUT_RETRY_MS) continue;
      threadsInFlight.set(key, stamp);
      need.push({ id, key, stamp });
    }
    if (!need.length) return;
    const chunks: Array<typeof need> = [];
    for (let i = 0; i < need.length; i += TASK_THREADS_PER_CALL) chunks.push(need.slice(i, i + TASK_THREADS_PER_CALL));
    void (async () => {
      const rows: any[] = [];
      // The tasks a confirmed caller's answer left out.
      const leftOut: typeof need = [];
      let next = 0;
      const worker = async () => {
        while (next < chunks.length) {
          const chunk = chunks[next++];
          try {
            const items: any[] = (await convex.query(api.tasks.webGetByIds, { ids: chunk.map((c) => c.id) }))?.items ?? [];
            rows.push(...items);
            // An answer that arrives while the socket has no identity is a
            // stranger's: it names no task, and says nothing about any.
            if (confirmedRef.current) {
              const answered = new Set(items.map((row) => String(row._id)));
              for (const c of chunk) if (!answered.has(c.id)) leftOut.push(c);
            }
          } catch {
            // Asked again the next time the surface looks.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(THREAD_CALLS_AT_ONCE, chunks.length) }, worker));
      if (rows.length) holdTaskThreads(rows);
      const at = Date.now();
      for (const c of leftOut) threadsLeftOut.set(c.key, { stamp: c.stamp, at });
      for (const c of need) if (threadsInFlight.get(c.key) === c.stamp) threadsInFlight.delete(c.key);
    })();
  }, [convex, tasks, threads, enabled, confirmed, principal]);
}

/** Write the threads these task rows carry (the tasks.ts enrichTasks shape)
 *  into `taskComments`, and the rows themselves, thin, into `tasks`. */
export function holdTaskThreads(rows: any[]): void {
  const store = useInboxStore.getState();
  const held = store.taskComments as Record<string, TaskCommentsRow>;
  const now = Date.now();
  const threadRows = rows.map((row) => taskCommentsRow(row, held[String(row._id)], now)).filter((r): r is TaskCommentsRow => !!r);
  if (threadRows.length) store.syncTable("taskComments", threadRows);
  store.syncTable("tasks", rows, { isDelta: true });
}
