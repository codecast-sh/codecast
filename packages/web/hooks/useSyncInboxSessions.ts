import { useRef, useCallback, useState } from "react";
import { focusHoldsSession } from "../store/priorityFocus";
import { useMutation, useConvex, type ConvexReactClient } from "convex/react";
import { captureError } from "../lib/analytics";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, InboxSession, classifySession, claimsViewer, isSub, isConvexId } from "../store/inboxStore";
import { agentStatusAt } from "../lib/liveness";
import { WORKING_SET_RECENCY_MS, agentAnswersRow, dialogAsks, openDialogOf } from "@codecast/shared/contracts";
import { livenessMapOf } from "@codecast/shared/contracts/inboxSplit";
import { startWarmLoop } from "./inboxWarm";
import { toast } from "sonner";
import { soundIdle } from "../lib/sounds";
import { useConvexSync } from "./useConvexSync";
import { INBOX_RECOVERY_STALE_MS, useRecoveryPoll } from "./useRecoveryPoll";
import { useIsSyncHost } from "./useSyncRole";
import { queryWithSignal } from "../lib/queryWithSignal";
import { useEnsureDispatch } from "./useEnsureDispatch";
import { useLiveInboxSessions, applyInboxListPayload, settleDisownClaims, LIST_INBOX_SESSIONS_ARGS } from "./useLiveInboxSessions";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { querySplitWhole, useSplitQueryNoThrow } from "./useSplitQuery";
import { useFeederError } from "./useSyncCollection";
import { onSyncWake } from "./syncWake";
import { startLivenessHold } from "./livenessHold";
import { subscribeCoarseTick } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";
import { cancelReconcileCrawl, crawlResetsFor, runReconcileCrawl, syncMetaKey } from "./reconcileCrawl";
import { inboxCrawlWsKey, inboxFloorStamped } from "./syncMetaKeys";
import { collectGhostSweepCandidates } from "./ghostSweep";
import { applyEntityIds, emptyIdsByCollection } from "./useSyncChangeFeed";

import { useMountEffect } from "./useMountEffect";

const LIVE_STATUS_REST_MS = 2_000;

// The completeness floor for the inbox session list. The live listInboxSessions
// subscription returns only the ~200 most-recently-updated sessions, so idle ones
// sink below that window and are absent from a cold cache. The floor pages EVERY
// inbox session in the shared recency horizon once into the never-prune sessions
// cache (older sessions stay reachable via search/open). Per-session enrichment
// (message read + children + plan/task gets) is heavy, so pages stay small — a
// big page times out the UDF. Cut once per cold or resynced cache; from then on
// the sync log is the only healer (see the floor effect below).
const SESSIONS_FLOOR_WINDOW_MS = WORKING_SET_RECENCY_MS;
const SESSIONS_FLOOR_PAGE_SIZE = 75;
const SESSIONS_FLOOR_PAGE_DELAY_MS = 60;
/** How often an uncut floor is tried again (watchInboxFloor). */
export const SESSIONS_FLOOR_RETRY_MS = 60_000;
// The stub sweep's cadence: a timer plus the wake bus, because timers freeze
// while a window is backgrounded. Purely local cruft cleanup — no server call.
const STUB_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
// Stub-sweep policy (age floors + candidate selection) lives in ./ghostSweep
// so the selection is unit-testable without this hook's React/Convex imports.


export function waitingSoundKey(session: InboxSession, queued: Set<string>): string | null {
  // A message the user just queued means they already acted; a pinned row
  // lives in its own group and never chimes.
  if (queued.has(session._id) || session.is_pinned) return null;
  // Only a genuine claim on the human chimes: the SHARED verdict's
  // needs_input (a delivered or parked settle is quiet) — the server's
  // needs-input push stands down on the same verdict.
  // A wait its agent owner answers rings nobody (shared agentAnswersRow): the
  // agent is told, and the server's push stands down the same way.
  if (agentAnswersRow(session)) return null;
  const now = Date.now();
  const c = classifySession(session, now);
  if (!c.waiting || c.rest !== "needs_input") return null;
  const status = agentStatusAt(session, now);
  const kind = session.awaiting_input
    ? "awaiting_input"
    : status === "permission_blocked"
    ? "permission_blocked"
    : status || (session.is_unresponsive ? "unresponsive" : "idle");
  // An older message landing late moves the count and leaves a terminal dialog
  // open, and so does its status going stale, so a dialog's episode is when its
  // card was written.
  if (session.dialog_at != null && dialogAsks(session, status)) return `${session._id}:dialog:${session.dialog_at}`;
  return `${session._id}:${session.message_count}:${kind}`;
}

// The waiting episode a session is in now, or null when it is not waiting on
// the person or is set aside. Stand down on every TRIAGED row — the full set
// the server stands down on. This sound and the needs-input push
// (convex/notifications.ts checkNeedsInput) are deliberate mirrors: the server
// bails on `inbox_dismissed_at || inbox_stashed_at` outright, and on a killed
// row via classifyWorkState's `killed` precedence. Setting a session aside is
// the user saying "not now" whichever gesture they used, so all three belong
// here. isSub (store) is the other half of the mirror: it stands down on
// subagents, parent-linked rows AND agent-spawned rows
// (isAgentSpawnedConversation), matching the server's "subagent" +
// "agent_spawned" reasons. A worktree is NOT a stand-down reason on either
// side — a human-started worktree/cloud session chimes and pushes.
function triaged(session: InboxSession): boolean {
  return !!(session.inbox_dismissed_at || session.inbox_stashed_at || session.inbox_killed_at);
}

export function currentWaitingKey(session: InboxSession, queued: Set<string>): string | null {
  if (triaged(session) || isSub(session)) return null;
  return waitingSoundKey(session, queued);
}

/** Whether the store still shows the waiting episode `key` names (a
 *  `waitingSoundKey`), asked at the moment its chime or banner would go out.
 *  A session the store does not hold is taken as still waiting. */
export function stillWaiting(key: string): boolean {
  const s = useInboxStore.getState();
  const session = s.sessions[key.split(":")[0]];
  return !session || currentWaitingKey(session, s.sessionsWithQueuedMessages) === key;
}

/** Whether the request a banner announces, written at `since`, has been
 *  answered: the store shows the session no longer waiting, on a status
 *  written after the request (answering sets the agent moving again). A session
 *  whose newer status has not reached the store yet still counts as waiting,
 *  so sync lag never drops a banner for a request that stands. */
export function requestAnsweredSince(sessionId: string, since: number): boolean {
  const s = useInboxStore.getState();
  const session = s.sessions[sessionId];
  // Whether it still waits, not whether it would chime: a pinned, queued or
  // agent-spawned session can still owe the person an answer.
  if (!session || classifySession(session, Date.now()).waiting) return false;
  // The status is stamped by the daemon's clock and the request by the
  // server's: a few seconds of slack keeps a skewed clock from reading an
  // older status as the answer.
  return (session.agent_status_updated_at ?? 0) > since + STATUS_CLOCK_SLACK_MS;
}

const STATUS_CLOCK_SLACK_MS = 5_000;

export function shouldPlayWaitingSound(
  sessions: InboxSession[],
  queued: Set<string>,
  prevWaiting: Map<string, boolean> | null,
  notifiedKeys: Map<string, string>,
): { play: boolean; keys: string[]; nextWaiting: Map<string, boolean> } {
  let play = false;
  const keys: string[] = [];
  const nextWaiting = new Map<string, boolean>();
  // A terminal dialog chimes once per machine while a session that already
  // rang still shows it, as the server's push does (convex lib/terminalDialog).
  const rungDialogs = new Set<string>();
  for (const s of sessions) {
    const dialog = openDialogOf(s);
    const key = dialog && currentWaitingKey(s, queued);
    if (dialog && key && notifiedKeys.get(s._id.toString()) === key) rungDialogs.add(dialog.key);
  }

  for (const session of sessions) {
    // `continue` for a triaged row rather than a falsy key on purpose: leaving
    // the id out of nextWaiting makes a later revival re-observe the session
    // fresh, so no chime fires for a waiting episode that began while it was
    // set aside.
    if (triaged(session)) continue;
    const id = session._id.toString();
    const key = currentWaitingKey(session, queued);
    nextWaiting.set(id, !!key);
    if (!key) continue;

    const lastKey = notifiedKeys.get(id);
    if (!prevWaiting?.has(id)) {
      notifiedKeys.set(id, key);
      continue;
    }

    if (lastKey !== key) {
      const dialog = openDialogOf(session);
      if (dialog && rungDialogs.has(dialog.key)) { notifiedKeys.set(id, key); continue; }
      if (dialog) rungDialogs.add(dialog.key);
      play = true;
      keys.push(key);
      notifiedKeys.set(id, key);
    }
  }

  return { play, keys, nextWaiting };
}

export { inboxCrawlWsKey, inboxFloorStamped };

// The floor's second half, pure: the cached rows a complete floor did not
// return. A recut floor cannot carry what left the inbox scan while this
// client was away (a killed row is out of it, a deleted row is gone), so
// these are re-read by id through the authorized byIds path: returned rows
// land with their hidden stamps, omitted ids are gone and prune. Only rows
// byIds must return are probed that way (byIdsMustReturn); a foreign row that
// claims this principal is settled without a prune (settleDisownClaims).
export function floorProbeIds(cached: Iterable<string>, returned: Iterable<string>): string[] {
  const seen = new Set(returned);
  const out: string[] = [];
  for (const id of cached) if (isConvexId(id) && !seen.has(id)) out.push(id);
  return out;
}

// Which cached rows the pruning probe may stand behind: those byIds must
// return while they exist, which is the rows this principal runs
// (collectInboxSessionsByIds admits the runner unconditionally). Its omission
// of such a row proves the row gone. Everything else byIds may omit while the
// row lives on: a teammate's row the team feeder merged into this cache is
// outside both the floor and byIds, and a foreign row whose owned_by_me claim
// went stale (a disown emits nothing to the departed owner) is omitted once
// the owner set drops this principal. Probing either would read the omission
// as gone and prune a row that may still be team-visible, with a durable
// exclude. A row with no user_id is unknown and probed.
export function byIdsMustReturn(
  row: { user_id?: string | null },
  principalId: string | null | undefined,
): boolean {
  return !row.user_id || row.user_id === principalId;
}

// The personal liveness overlay into the store: FACT fields merge onto the
// cached rows; the STAMPS and envelope land in the "mine" slot of the
// ephemeral sessionsProjection buffer, never on rows (sync-convergence C1).
// The subscription, the recovery probe, the digest comparer's heal and the
// simulator's host apply through it, so no pass forks the payload shape.
// Returns the liveness map, or null when the payload held none.
export function applyMineLivenessPayload(data: any): Record<string, any> | null {
  const liveness = livenessMapOf(data);
  if (!liveness) return null;
  useInboxStore.getState().applyInboxLivenessPayload("mine", data);
  return liveness;
}

// The floor's gate inputs, read off one store state for one principal. The
// hook subscribes to each field; the simulator reads them all at once.
export type InboxFloorFlags = {
  wsKey: string;
  principalId: string | null | undefined;
  hydrated: boolean;
  floorStamped: boolean;
  logStamped: boolean;
};
export function inboxFloorFlags(s: ReturnType<typeof useInboxStore.getState>, principalId: string | null | undefined): InboxFloorFlags {
  const wsKey = inboxCrawlWsKey(principalId);
  return {
    wsKey,
    principalId,
    hydrated: s.clientStateInitialized,
    floorStamped: inboxFloorStamped(s, principalId),
    logStamped: principalId != null && s.syncLogScopeStamps[`user:${principalId}`] !== undefined,
  };
}

/**
 * THE COMPLETENESS FLOOR, one step: cut it when the gates allow, else do
 * nothing. Fire-and-forget like runReconcileCrawl, which it starts.
 *
 * Cut once per cold or resynced cache; the clock only retries one that ended
 * uncut (watchInboxFloor). It pages every
 * session in the horizon into the cache and stamps backfilledAt (the digest
 * compare's cold-replica gate). Everything after it rides the sync log: every
 * hide, restore, pin, rename and delete is a log action, so there is no set to
 * re-crawl and nothing to reconcile. The watermark clears when the log can no
 * longer prove the gap (retention passed this client's cursor, or a cursor
 * never existed) in the applier's resync path (clearCrawlMetaForScope), and
 * the floor is recut.
 *
 * Cut after the applier stamped the scope cursors (E8 / D9, the logStamped
 * gate): a floor queried before the stamp can miss writes that commit between
 * its query and the heads capture. Keyed by the principal: account A's floor
 * must not stand in for account B's.
 */
export function runInboxFloorStep(convex: Pick<ConvexReactClient, "query">, flags: InboxFloorFlags): void {
  const { wsKey, principalId, hydrated, floorStamped, logStamped } = flags;
  if (!hydrated || wsKey === "skip" || floorStamped || !logStamped) return;
  // ONE stable lower bound for the whole floor: it becomes the paginated
  // index bound, and a wall-clock value recomputed per page would make each
  // page a different query (InvalidCursor).
  const floorSince = Date.now() - SESSIONS_FLOOR_WINDOW_MS;
  const cachedRows = Object.entries(useInboxStore.getState().sessions);
  const cached = cachedRows.filter(([, row]) => byIdsMustReturn(row, principalId)).map(([id]) => id);
  // Foreign rows that claim this principal: the floor may not return them, and
  // byIds settles the claim without pruning.
  const claimed = principalId
    ? cachedRows.filter(([, row]) => claimsViewer(row, principalId)).map(([id]) => id)
    : [];
  runReconcileCrawl({
    namespace: "sessions",
    wsKey,
    // The durable watermark (floorStamped) is the gate; the runner's own
    // throttle must not hold a recut floor back.
    throttleMs: 0,
    pageDelayMs: SESSIONS_FLOOR_PAGE_DELAY_MS,
    maxPages: 200,
    since: floorSince,
    fetchPage: async (cursor, since) => {
      const page: any = await convex.query(api.conversations.listInboxSessionsPaginated, {
        since,
        paginationOpts: { numItems: SESSIONS_FLOOR_PAGE_SIZE, cursor },
      });
      return { rows: page.page ?? [], isDone: page.isDone, continueCursor: page.continueCursor };
    },
    // syncTable("sessions") is isDelta/never-prune (SYNC_REGISTRY): additive overlay.
    onPage: (rows) => useInboxStore.getState().syncTable("sessions", rows as unknown as InboxSession[]),
    onComplete: async (all) => {
      useInboxStore.getState().syncTable("sessions", all as unknown as InboxSession[]);
      // The warm-cache probe (floorProbeIds): only a cache that had rows
      // before this floor can hold one the floor did not return. Safe on a
      // resumed (partial) floor too: byIds answers with the truth for every
      // id, so the only cost of a wider probe is reads.
      const returned = all.map((r: any) => String(r._id));
      const stale = floorProbeIds(cached, returned);
      if (stale.length) await applyEntityIds(convex, { ...emptyIdsByCollection(), sessions: stale });
      const unsettled = floorProbeIds(claimed, returned);
      if (unsettled.length) await settleDisownClaims(convex, unsettled);
    },
  });
}

/**
 * Keep trying the floor until it is cut. A floor can end uncut: a page that
 * failed five times, a walk stopped at maxPages, a final pass that threw. None
 * of them moves a flag the hook watches, so without this the page session never
 * stamps backfilledAt and the digest compare skips every look (a desktop window
 * sat an hour that way, 2027-01-02). Each try reads the gates afresh, resumes at
 * the checkpoint the last one left, and does nothing while a floor is running or
 * once it is cut.
 */
export function watchInboxFloor(
  convex: Pick<ConvexReactClient, "query">,
  principalId: string | null | undefined,
  subscribeTick: (intervalMs: number, fn: () => void) => () => void = subscribeCoarseTick,
): () => void {
  return subscribeTick(SESSIONS_FLOOR_RETRY_MS, () => {
    runInboxFloorStep(convex, inboxFloorFlags(useInboxStore.getState(), principalId));
  });
}

export function useSyncInboxSessions() {
  // Wire the store's server dispatch (split out so a screen can ensure dispatch
  // without these inbox subscriptions — see useEnsureDispatch).
  useEnsureDispatch();

  const convex = useConvex();
  // Favorites as full inbox rows, force-loaded regardless of the 30d window so the
  // Favorites view can resolve a months-old kept session. Merged into the SAME
  // sessions cache (delta, never-prune) but deliberately NOT into liveInboxIds —
  // an old favorite reaches the shelf without re-entering the active desk. Liveness
  // rides the sessionsLiveness overlay below, same as the inbox list.
  // Every subscription here is a feeder (useQueryNoThrow, never useQuery): the
  // store keeps its cached rows through a terminal server error instead of the
  // whole feeder set unmounting — see useLiveInboxSessions.
  // A follower window (the call panel, the people window) receives `sessions`
  // and the overlay's projection over replication, as it does the base list
  // (useLiveInboxSessions): the overlay re-runs on every heartbeat and its
  // whole payload re-sends each time, so a second subscriber doubled the
  // desktop's largest stream (34 MB in 90s per window, 2026-10-08).
  const isSyncHost = useIsSyncHost();
  const favorites = useQueryNoThrow(api.conversations.listFavoriteSessions, isSyncHost ? { include_liveness: false } : "skip");
  useFeederError("conversations.listFavoriteSessions", favorites.error);
  const favoriteSessions = favorites.data;
  // Changes that come close together are read on a clock, as the list is (INBOX_LIST_REST_MS), but a shorter one: this
  // says who is working and who asks. The largest account ran it back to back, 33 times a minute at 1.5 s (2027-01-01).
  const liveness = useSplitQueryNoThrow(api.conversations.sessionsLiveness, isSyncHost ? {} : "skip", "liveness", { rest: LIVE_STATUS_REST_MS });
  useFeederError("conversations.sessionsLiveness", liveness.error);
  const sessionLiveness = liveness.data;
  const clientStateQ = useQueryNoThrow(api.client_state.get, {});
  useFeederError("client_state.get", clientStateQ.error);
  const clientState = clientStateQ.data;
  const currentUserQ = useQueryNoThrow(api.users.getCurrentUser, {});
  useFeederError("users.getCurrentUser", currentUserQ.error);
  const currentUser = currentUserQ.data;
  // Bookmarks sync lives here (not in the Sidebar) so the store's bookmarks
  // list is populated wherever DashboardLayout mounts — the Sidebar AND every
  // conversation-view bookmark toggle read their on/off state from this one
  // local list, making toggles instant and consistent.
  const bookmarksQ = useQueryNoThrow(api.bookmarks.listBookmarks, {});
  useFeederError("bookmarks.listBookmarks", bookmarksQ.error);
  const bookmarks = bookmarksQ.data;
  const syncTable = useInboxStore((s) => s.syncTable);
  const pruneDrafts = useMutation(api.client_state.pruneDeadDrafts);
  const prunedRef = useRef(false);

  const prevActiveIdsRef = useRef<Set<string> | null>(null);
  const prevWaitingMapRef = useRef<Map<string, boolean> | null>(null);
  const notifiedWaitingKeysRef = useRef(new Map<string, string>());
  const lastSyncRef = useRef(Date.now());
  const lastLivenessSyncRef = useRef(Date.now());
  const lastUserSyncRef = useRef(Date.now());

  // Message warming: one store-driven loop per window over the RENDERED order
  // (startWarmLoop in inboxWarm.ts). It runs in followers too, which hold their
  // own message cache and have no feeders to drive it.
  useWatchEffect(() => startWarmLoop(convex), [convex]);


  // The base live session list — syncTable + liveInboxIds — is shared with the
  // standalone palette window via useLiveInboxSessions so both windows feed
  // findReusableBlankSession the SAME truth. Here we layer on the message
  // prefetch (instant clicks) and the recovery-poll watermark; the shared payload
  // carries null liveness (include_liveness:false), so the idle/needs-input sound
  // stays on the sessionsLiveness overlay below where liveness actually changes.
  const { data: inboxSessions, error: inboxError } = useLiveInboxSessions({
    onSync: () => {
      lastSyncRef.current = Date.now();
    },
  });

  // Merge favorites into the session cache WITHOUT touching liveInboxIds — these
  // rows back the Favorites view and the sidebar peek; they must not be treated
  // as the live recent set (that would drag old favorites onto the active desk).
  useConvexSync(favoriteSessions, useCallback((data: any) => {
    const sessions = data?.sessions ?? data;
    if (!Array.isArray(sessions)) return;
    syncTable("sessions", sessions as unknown as InboxSession[]);
  }, [syncTable]), { coalesceMs: 500 });

  // Liveness overlay: a small {convId: {facts + projection stamps}} map, plus
  // the projection envelope (sync-convergence C1). The ONLY inbox channel that
  // re-runs on heartbeats. The applier splits it: FACT fields merge onto the
  // cached rows; the STAMPS and envelope land in the "mine" slot of the
  // ephemeral sessionsProjection buffer, never on rows. The idle/needs-input
  // sound lives here because "went idle" IS a liveness change — it reads the
  // post-merge store rows (bounded to the payload's ids) so it sees the
  // overlaid values.
  useConvexSync(sessionLiveness, useCallback((data: any) => {
    const liveness = applyMineLivenessPayload(data);
    if (!liveness) return;
    const store = useInboxStore.getState();
    // "Only my top priorities" holds the chime as the server holds the push.
    const merged = Object.keys(liveness)
      .map((id) => store.sessions[id])
      .filter((row) => row && !focusHoldsSession(store as any, row as any)) as InboxSession[];
    const soundState = shouldPlayWaitingSound(
      merged,
      store.sessionsWithQueuedMessages,
      prevWaitingMapRef.current,
      notifiedWaitingKeysRef.current,
    );
    for (const key of soundState.keys) soundIdle(key, () => stillWaiting(key));
    prevWaitingMapRef.current = soundState.nextWaiting;
    lastLivenessSyncRef.current = Date.now();
  }, []), { coalesceMs: 300 });

  useConvexSync(clientState, useCallback((data: any) => {
    useInboxStore.getState().syncTable("clientState", data);
    // Folds kept on this device before they were shared become the account's,
    // unless another device's map has already arrived (store adoptLegacyInboxFolds).
    if (data) useInboxStore.getState().adoptLegacyInboxFolds();
    // One-time self-heal: if the server's client_state has accumulated more
    // drafts than Convex can patch (>~1000), prune dead entries. Otherwise
    // every subsequent dispatch that touches client_state would fail with
    // "Object has too many fields".
    if (!prunedRef.current && data?.drafts && typeof data.drafts === "object") {
      const draftCount = Object.keys(data.drafts).length;
      if (draftCount > 800) {
        prunedRef.current = true;
        pruneDrafts({}).catch((e) => console.error("[sync] prune drafts failed", e));
      }
    }
  }, [pruneDrafts]));

  useConvexSync(currentUser, useCallback((data: any) => {
    useInboxStore.getState().syncTable("currentUser", data);
    lastUserSyncRef.current = Date.now();
  }, []));

  useConvexSync(bookmarks, useCallback((data: any) => {
    useInboxStore.getState().syncTable("bookmarks", data);
  }, []));

  // Recovery heartbeat: a Convex subscription can silently stall after
  // sleep/wake or WebSocket reconnection, and each one stalls independently.
  // Poll a one-shot query to catch divergence — same pattern as
  // useConversationMessages' watermark loop.
  useRecoveryPoll(lastSyncRef, useCallback(async (signal: AbortSignal) => {
    // A follower has no subscription of its own to recover.
    if (!isSyncHost) return;
    // `_probe` makes this a novel query token so Convex round-trips instead of
    // serving the (possibly stalled) cache of the live listInboxSessions
    // subscription — otherwise the "recovery" just re-reads the staleness.
    const fresh: any = await querySplitWhole(convex, api.conversations.listInboxSessions, LIST_INBOX_SESSIONS_ARGS, "list", signal);
    if (signal.aborted || !applyInboxListPayload(fresh, convex)) return;
    lastSyncRef.current = Date.now();
  }, [convex, isSyncHost]), INBOX_RECOVERY_STALE_MS);

  // Liveness can stall independently of the base list — recover it on the same
  // cadence so a frozen subscription doesn't leave every session reading a stale
  // (or null) agent_status after a sleep/reconnect.
  useRecoveryPoll(lastLivenessSyncRef, useCallback(async (signal: AbortSignal) => {
    if (!isSyncHost) return;
    const fresh: any = await querySplitWhole(convex, api.conversations.sessionsLiveness, {}, "liveness", signal);
    if (signal.aborted || !applyMineLivenessPayload(fresh)) return;
    lastLivenessSyncRef.current = Date.now();
  }, [convex, isSyncHost]), INBOX_RECOVERY_STALE_MS);

  // The liveness hold (livenessHold.ts): after a launch from cache, a
  // suspension or a dropped socket, placement reads the facts at the moment
  // they were last current until one fresh read lands. Only the host holds:
  // it is the window that runs the read that releases it.
  useWatchEffect(() => {
    if (!isSyncHost) return;
    const store = useInboxStore;
    return startLivenessHold({
      now: Date.now,
      hydrated: () => store.getState().clientStateInitialized,
      sessions: () => store.getState().sessions,
      heldAt: () => store.getState().livenessHeldAt,
      holdSeq: () => store.getState().livenessHoldSeq,
      hold: (at) => store.getState().holdLiveness(at),
      release: (seq) => store.getState().releaseLiveness(seq),
      probe: async (signal) => {
        const fresh: any = await querySplitWhole(convex, api.conversations.sessionsLiveness, {}, "liveness", signal);
        if (signal.aborted || !applyMineLivenessPayload(fresh)) return false;
        lastLivenessSyncRef.current = Date.now();
        return true;
      },
      connected: () => convex.connectionState().isWebSocketConnected,
      hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
      onTick: (fn) => subscribeCoarseTick(15_000, fn),
      onConnection: (fn) => convex.subscribeToConnectionState(fn),
      onWake: onSyncWake,
      onStore: (fn) => store.subscribe(fn),
    });
  }, [convex, isSyncHost]);

  // currentUser carries daemon_last_seen — the input to the CLI-offline banner.
  // Its subscription stalls independently of listInboxSessions (sessions can
  // keep syncing while the user doc freezes), which made the banner climb a
  // false "offline for Nh" while the daemon was healthy. The daemon refreshes
  // this every ~30s via heartbeat, so a 45s gap means the subscription stalled.
  //
  // Probe via getCurrentUserProbe, NOT getCurrentUser: ConvexReactClient.query()
  // returns the locally-cached result of any live subscription sharing the
  // (fn, args) token, so a bare getCurrentUser() probe reads back the exact
  // stale value it's meant to replace. getCurrentUserProbe has no live
  // subscriber, so its token is never cached and this always round-trips.
  useRecoveryPoll(lastUserSyncRef, useCallback(async (signal: AbortSignal) => {
    const fresh: any = await queryWithSignal(convex, api.users.getCurrentUserProbe, { _probe: Date.now() }, signal);
    if (signal.aborted || fresh === undefined) return;
    useInboxStore.getState().syncTable("currentUser", fresh);
    lastUserSyncRef.current = Date.now();
  }, [convex]), 45_000);

  // When the current session becomes dismissed elsewhere and has an
  // implementation session, OFFER the hop — never take it. A server sync must
  // not move the view (that's the "desktop randomly jumps" bug class); the
  // click on the toast is the gesture that authorizes the navigation.
  // eslint-disable-next-line no-restricted-syntax -- toast side effect on session list change
  useWatchEffect(() => {
    if (!inboxSessions) return;
    const sessionsList = (inboxSessions as any).sessions ?? inboxSessions;
    const activeIds = new Set<string>(
      sessionsList.filter((s: any) => !s.inbox_dismissed_at).map((s: any) => s._id.toString())
    );
    const prev = prevActiveIdsRef.current;
    if (prev) {
      const currentSessionId = useInboxStore.getState().currentSessionId;
      const sessions = useInboxStore.getState().sessions;
      const currentSession = currentSessionId ? sessions[currentSessionId] : null;
      if (currentSession && prev.has(currentSession._id) && !activeIds.has(currentSession._id)) {
        const synced = (sessionsList as any[]).find((s) => s._id.toString() === currentSession._id);
        const implId = synced?.implementation_session?._id;
        if (implId) {
          toast.info("This session was handed off to an implementation session", {
            action: {
              label: "Open",
              onClick: () => useInboxStore.getState().navigateToSession(implId),
            },
            duration: 10_000,
          });
        }
      }
    }
    prevActiveIdsRef.current = activeIds;
  }, [inboxSessions]);

  // Publish the inbox's first-load state so the header SyncStatusChip spins
  // during the cold-open "data syncing in" phase. The live subscription returns
  // undefined until the first server response lands; after that it updates in
  // place, so this only lights up on a genuine cold open, not on warm in-app
  // navigation. Kept in `liveLoading` (not `syncProgress`) so the chip tracks
  // this fast first payload, never the minutes-long background reconcile crawl.
  // A failed subscription is not a cold open still loading: the chip must not
  // spin on a server error the cache already covers.
  useWatchEffect(() => {
    useInboxStore.getState().setLiveLoading("sessions", inboxSessions === undefined && !inboxError);
  }, [inboxSessions, inboxError]);

  // BACKGROUND RECONCILE — backfill every inbox session beyond the live window.
  // CRAWL ONLY: we never seed the live listInboxSessions subscription from the
  // watermark. The live channel is the completeness FLOOR; turning it into a
  // since-delta would drop the very floor-only idle sessions this is meant to
  // recover (the regression we hit on tasks). First pass = full backfill; later
  // passes page only sessions changed since the persisted watermark. Gated on
  // hydration so it resumes from the restored watermark, durably throttled so a
  // relaunch within the window serves the hydrated cache. Reuses runReconcileCrawl.
  const hydrated = useInboxStore((s) => s.clientStateInitialized);
  const redroveHydratedPendingRef = useRef(false);
  useWatchEffect(() => {
    if (!hydrated || redroveHydratedPendingRef.current) return;
    redroveHydratedPendingRef.current = true;
    // Covers the crash-sized gap between a parked create's by_session_id rekey
    // and the timer that queues its first message. Pending bubbles are persisted
    // with client ids, so boot redelivery is safe and server-idempotent.
    const store = useInboxStore.getState();
    void store.redrivePendingMessages().catch(captureError);
    store.resumePostCreateSessionIntents();
  }, [hydrated]);
  // THE COMPLETENESS FLOOR: see runInboxFloorStep for the rules and gates.
  const principalId = currentUser?._id?.toString();
  const sessWsKey = inboxCrawlWsKey(principalId);
  const floorStamped = useInboxStore((s) => inboxFloorFlags(s, principalId).floorStamped);
  const logStamped = useInboxStore((s) => inboxFloorFlags(s, principalId).logStamped);
  // A resync supersedes a floor in flight even when it had not stamped yet
  // (floorStamped stays false): relaunch on the reset itself.
  const floorReset = useInboxStore((s) => crawlResetsFor(s, syncMetaKey("sessions", sessWsKey)));
  // eslint-disable-next-line no-restricted-syntax -- cleanup keyed to the principal; cancels an in-flight floor on wsKey change
  useWatchEffect(() => () => cancelReconcileCrawl("sessions"), [sessWsKey]);
  useWatchEffect(() => {
    runInboxFloorStep(convex, { wsKey: sessWsKey, principalId, hydrated, floorStamped, logStamped });
  }, [convex, sessWsKey, principalId, hydrated, floorStamped, logStamped, floorReset]);
  useWatchEffect(() => (floorStamped ? undefined : watchInboxFloor(convex, principalId)), [convex, principalId, floorStamped]);

  // THE STUB SWEEP — local cruft only. An optimistic create that never landed
  // server-side exists in this cache alone; a stub the user typed into is a
  // stuck message and is re-created instead. Server-side deletions are not
  // this sweep's job: a hard delete is a sync-log delete action, and the log
  // applier prunes the row on authorized absence (useSyncChangeFeed).
  const [sweepNonce, setSweepNonce] = useState(0);
  useMountEffect(() => {
    const id = setInterval(() => setSweepNonce((n) => n + 1), STUB_SWEEP_INTERVAL_MS);
    const offWake = onSyncWake(() => setSweepNonce((n) => n + 1));
    return () => {
      clearInterval(id);
      offWake();
    };
  });
  const lastSweepRef = useRef(0);
  useWatchEffect(() => {
    if (!hydrated) return;
    // Wake events can bump the nonce in bursts (cmd-tab flurries).
    if (Date.now() - lastSweepRef.current < 60 * 1000) return;
    lastSweepRef.current = Date.now();
    const store = useInboxStore.getState();
    const { stubs, strandedStubs } = collectGhostSweepCandidates(store);
    if (stubs.length) store.pruneGhostSessions(stubs);
    // Stranded stubs the user typed into: re-create + re-send so a "New Session"
    // whose create was given up (offline/outage/rate-limit) stops being a
    // permanently stuck ghost. Idempotent server-side, so a stub mid outbox
    // replay just resolves to the same row.
    for (const stubId of strandedStubs) store.healStrandedStub(stubId).catch((err) => captureError(err, { source: "stub-heal", stubId }));
  }, [sweepNonce, hydrated]);

  return { activeSessions: inboxSessions };
}
