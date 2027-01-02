import { api } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useInboxStore, isConvexId, ensureHydrated, visualOrderViewSig, inboxMemberRows, placeInboxRows, sessionRowFromConversation, sessionStructuralSig, pendingSendIdsOf, type InboxSession } from "../store/inboxStore";
import { makeCollectionSig } from "../store/wakeSig";
import { whenInputQuiet } from "../lib/inputQuiet";
import { windowDrawsTranscripts } from "../lib/windowRole";
import { windowOrgTree } from "../store/orgSlice";
import { cleanThreadOf, warmCleanThread } from "./cleanThreadSync";
import { shareTokenArg } from "../lib/shareTokenScope";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { buildDecisionQueue } from "./useDecisionQueue";
import { addressedRefsOf, addressedRefsSig, type AddressedRef } from "../lib/addressedRefs";
import { entityTypeInStore, findEntityInStore } from "../lib/liveEntities";

// Background warming of inbox conversations so opening one is instant.
//
// The warm order starts with WHAT THE USER IS LOOKING AT: the store's rendered
// order (visualOrder → placeInboxRows → the view mode, scope, show-old fold and
// chip filters), not the server's live payload. The live window is ~200 rows in
// most-actionable-first order; the flat "All"/"recent" views, the show-old fold,
// a project chip and team scope all draw from the wider local cache, so a loop
// over the payload never touched the rows those views actually show. After the
// rendered rows come the inbox rows the render hides (warmOrder), so every
// inbox session is warm whatever the view.
//
// Depth is tiered by on-screen rank. The rows at the top of the list get the
// same 200-row page the open path fetches on a cold open (and are deepened to
// it when the cache holds a shorter tail); everything further down gets the
// newest WARM_TAIL_ROWS only. The tiers are what keep "aggressive" bounded:
// warming a thousand rows to 200 image-bearing messages each is the RAM
// balloon the in-memory eviction cap exists to fight.
//
// Three cases per row, in on-screen order:
//   Cold (nothing in memory): restore from IDB, else fetch the newest page.
//   Shallow (in the deep tier, holding fewer than WARM_DEEP_ROWS with older
//     rows on the server): prepend one page — the exact fetch scroll-up does.
//   Stale (message_count grew past what we last synced): append the delta,
//     walking forward from our newest cached message.

/** Newest-page size for rows at the top of the rendered list. Matches the open
 *  path's snapshot page (useConversationMessages), so a warmed row opens with the
 *  same window a cold open would have fetched. */
export const WARM_DEEP_ROWS = 200;
/** How many rows from the top of the rendered list get the deep window. */
export const WARM_DEEP_RANKS = 80;
/** Newest-page size for every row below the deep tier: the slice the
 *  conversation view paints on open, so the click is instant. */
export const WARM_TAIL_ROWS = 60;
/** Newest team-feed rows warmed per feed: the ones on screen when the
 *  activity page opens. */
export const WARM_FEED_ROWS = 30;
/** Cold warms started per pass — a freshly loaded inbox must not fire a query
 *  per row at once; the rest drain over later passes (every list change, every
 *  view change, and the 15s recovery poll). */
export const MAX_COLD_WARM_PER_PASS = 100;
/** Deepen fetches started per pass. */
export const MAX_DEEPEN_PER_PASS = 20;

export type WarmAction =
  | { kind: "row"; id: string }
  | { kind: "cold"; id: string; rows: number; serverCount: number }
  | { kind: "deepen"; id: string; rows: number }
  | { kind: "delta"; id: string; after: number; serverCount: number };

export type WarmRow = {
  id: string;
  /** message_count from the store row; null when the row itself must be
   *  fetched first (a role's standing session the store lacks, or holds
   *  without is_anchor). */
  serverCount: number | null;
  storedCount: number;
  hasMoreAbove: boolean;
  /** Newest cached message timestamp (stored rows > 0). */
  newestTs: number | null;
  /** Where a delta read starts (see rereadAnchor); defaults to newestTs - 1. */
  rereadFrom?: number | null;
  /** Last message_count we synced up to, if any. */
  syncedCount: number | undefined;
  inFlight: boolean;
};

/** Target window for a row at rank `rank` in the rendered order. */
export function warmDepthForRank(rank: number): number {
  return rank < WARM_DEEP_RANKS ? WARM_DEEP_ROWS : WARM_TAIL_ROWS;
}

/** The pure planner: rows in on-screen order → the bounded fetch list. */
export function planWarm(rows: WarmRow[]): WarmAction[] {
  const actions: WarmAction[] = [];
  let cold = 0;
  let deepens = 0;
  rows.forEach((row, rank) => {
    if (row.inFlight || row.serverCount === 0) return;
    const depth = warmDepthForRank(rank);
    // No usable store row: fetch the row (a click would wait on it before
    // painting anything); the pass after it lands warms the messages.
    if (row.serverCount === null) {
      actions.push({ kind: "row", id: row.id });
      return;
    }
    if (row.storedCount === 0) {
      if (cold >= MAX_COLD_WARM_PER_PASS) return;
      cold++;
      actions.push({ kind: "cold", id: row.id, rows: depth, serverCount: row.serverCount });
      return;
    }
    if (row.storedCount < depth && row.hasMoreAbove) {
      if (deepens >= MAX_DEEPEN_PER_PASS) return;
      deepens++;
      actions.push({ kind: "deepen", id: row.id, rows: depth - row.storedCount });
      return;
    }
    if (row.serverCount <= (row.syncedCount ?? 0) || row.newestTs === null) return;
    actions.push({ kind: "delta", id: row.id, after: row.rereadFrom ?? row.newestTs - 1, serverCount: row.serverCount });
  });
  return actions;
}

type ConvexClient = { query: (fn: any, args: any) => Promise<any> };

/**
 * Where a forward read of a cached window starts. Usually one ms before the
 * newest row, so a row cached mid-stream comes back whole. A hosted turn
 * streams into one row and then adds more after it, so its stale copy can sit
 * anywhere in the window: a hosted conversation (short by nature) re-reads
 * its whole cached window, and mergeMessages replaces every changed copy.
 */
export function rereadAnchor(msgs: readonly { timestamp: number }[] | undefined, agentType: string | null | undefined): number | null {
  if (!msgs?.length) return null;
  const from = isHostedAgentType(agentType) ? msgs[0] : msgs[msgs.length - 1];
  return from.timestamp - 1;
}

/**
 * Every row after `after`, paged forward and merged into the store. The one
 * forward read the warm delta, the open path's recovery and the hosted heal
 * share. Returns how many rows arrived, or null when the server refused
 * (no access yet, auth still loading).
 */
export async function readForward(convex: ConvexClient, conversationId: string, after: number, maxPages = 40): Promise<number | null> {
  let cursor = after;
  let fetched = 0;
  for (let i = 0; i < maxPages; i++) {
    const result = await convex.query(api.conversations.getNewMessages, {
      conversation_id: conversationId as Id<"conversations">,
      after_timestamp: cursor,
    });
    if (result === null) return fetched > 0 ? fetched : null;
    if (!result.messages?.length) break;
    useInboxStore.getState().mergeMessages(conversationId, result.messages, "append", { initialized: true });
    fetched += result.messages.length;
    if (!result.has_more || result.last_timestamp == null) break;
    cursor = result.last_timestamp;
  }
  return fetched;
}

// Module state (not hook refs): the personal sync, the team sync, the
// recovery polls and the open path all drive the same loop and must share one
// in-flight set — two callers warming the same row is the duplicate fetch this
// set exists to prevent.
const inFlight = new Set<string>();
// message_count we'd hold if caught up, per conversation. We warm the TAIL, so
// we always hold the newest message — nothing newer exists until message_count
// grows past this. Without it the delta branch re-fires an empty getNewMessages
// every pass for any conversation holding a partial window.
const syncedCount = new Map<string, number>();
// Row fetches tried this page life (runRow), whatever came back: a row the
// server withholds, or sends without is_anchor, is not asked for every pass.
const rowTried = new Set<string>();

/** One-shot older page. History walks must not subscribe: a live query on a
 *  long session re-runs on every conversation heartbeat and OCC-retries
 *  against a hot row.
 *
 *  The server pages by time alone, and a window can end between two rows of one
 *  time (a page is cut at a row count). So the page is asked up to AND
 *  including the oldest time held, or the rest of that time's rows would never
 *  be asked for; the callers drop the rows they hold by id. A page that is all
 *  of that one time would come back the same for ever, so it goes on below. */
export async function fetchOlderMessages(
  convex: ConvexClient,
  conversationId: string,
  before: number,
  limit: number,
): Promise<any> {
  const page = (below: number, size: number): Promise<any> => convex.query(api.conversations.getAllMessages, {
    conversation_id: conversationId as Id<"conversations">,
    limit: size,
    before_timestamp: below,
    ...shareTokenArg(conversationId),
  });
  const res = await page(before + 1, limit + 1);
  if (!res?.messages?.length || !res.has_more_above || res.messages[0].timestamp < before) return res;
  const older = await page(before, limit);
  return older?.messages ? { ...older, messages: [...older.messages, ...res.messages] } : older;
}

/** The args of a window around `center`. The 50/50 default is the window a
 *  message jump subscribes to (useConversationMessages' target mode), and a
 *  primed window (primeAroundWindow) is built the same way, so the two match
 *  key for key. */
export function aroundWindowArgs(conversationId: string, center: number, limitBefore = 50, limitAfter = 50) {
  return {
    conversation_id: conversationId as Id<"conversations">,
    center_timestamp: center,
    limit_before: limitBefore,
    limit_after: limitAfter,
    ...shareTokenArg(conversationId),
  };
}

/** One-shot around-window. Jump-to-start / jump-to-timestamp use this instead
 *  of useQuery so a window is not a live subscription. */
export async function fetchMessagesAround(
  convex: ConvexClient,
  conversationId: string,
  center: number,
  limitBefore: number,
  limitAfter: number,
): Promise<any> {
  return convex.query(api.conversations.getMessagesAroundTimestamp, aroundWindowArgs(conversationId, center, limitBefore, limitAfter));
}

// Jump windows fetched ahead of the jump (a navigator row pointed at or
// clicked), keyed by conversation and center. The live subscription a jump
// opens waits behind every other query on the window's one socket, which on
// a busy account is many seconds; a window primed here over a separate path
// lands first and the jump paints from it. Entries are short-lived: a window
// is only a starting point, and newer pages load through the usual paths.
// They hold one account's messages, so the whole map goes at an account
// boundary (clearPrimedWindows, from principalBoundary.ts, which runs at the
// token write before anything renders for the next account).
const PRIMED_TTL_MS = 60_000;
const PRIMED_MAX = 30;
const primedWindows = new Map<string, { at: number; result: Promise<any> }>();
const primedKey = (conversationId: string, center: number) => `${conversationId}:${center}`;

/** Drop every primed window: they were fetched for the account being left. */
export function clearPrimedWindows(): void {
  primedWindows.clear();
}

/** Start (or reuse) a jump window fetch. `fetchWindow` runs only when no
 *  fresh entry exists. A fetch that fails, or answers null (the server's
 *  answer when the reader may not see the conversation, as before sign-in
 *  finishes), leaves no entry behind, so the next prime fetches again. */
export function primeAroundWindow(conversationId: string, center: number, fetchWindow: () => Promise<any>): void {
  const key = primedKey(conversationId, center);
  const held = primedWindows.get(key);
  if (held && Date.now() - held.at < PRIMED_TTL_MS) return;
  const result = fetchWindow();
  primedWindows.set(key, { at: Date.now(), result });
  const drop = () => { if (primedWindows.get(key)?.result === result) primedWindows.delete(key); };
  result.then((data) => { if (!data) drop(); }, drop);
  while (primedWindows.size > PRIMED_MAX) primedWindows.delete(primedWindows.keys().next().value!);
}

/** The primed window for this jump, if one was started and is still fresh. */
export function primedAroundWindow(conversationId: string, center: number): Promise<any> | undefined {
  const held = primedWindows.get(primedKey(conversationId, center));
  return held && Date.now() - held.at < PRIMED_TTL_MS ? held.result : undefined;
}

/** Prepend up to `limit` older rows before the oldest cached one. The one
 *  history fetch behind scroll-up (useConversationMessages.loadOlder), the
 *  deepen tier and the open-path backfill. Resolves false when there was
 *  nothing local to page back from. */
export async function fetchOlderPage(convex: ConvexClient, conversationId: string, limit: number): Promise<boolean> {
  const oldest = useInboxStore.getState().messages[conversationId]?.[0]?.timestamp;
  if (oldest === undefined) return false;
  const res: any = await fetchOlderMessages(convex, conversationId, oldest, limit);
  if (!res?.messages) return false;
  useInboxStore.getState().mergeMessages(conversationId, res.messages, "prepend", {
    hasMoreAbove: res.has_more_above ?? false,
    initialized: true,
  });
  return true;
}

/** Bring one conversation's cached window up to `rows` if older rows exist —
 *  the open path calls this after anchoring on a short cached tail so the first
 *  scroll-up is already local. Shares the in-flight set with the warm loop. */
export function deepenConversation(convex: ConvexClient, conversationId: string, rows = WARM_DEEP_ROWS): Promise<void> {
  const st = useInboxStore.getState();
  const stored = st.messages[conversationId]?.length ?? 0;
  if (stored === 0 || stored >= rows || !st.pagination[conversationId]?.hasMoreAbove) return Promise.resolve();
  if (inFlight.has(conversationId)) return Promise.resolve();
  inFlight.add(conversationId);
  return fetchOlderPage(convex, conversationId, rows - stored)
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => inFlight.delete(conversationId));
}

function runCold(convex: ConvexClient, action: Extract<WarmAction, { kind: "cold" }>) {
  const { id, rows, serverCount } = action;
  inFlight.add(id);
  // A previously-opened session usually still sits in IDB — restore it for
  // free and only go to the network on a real miss. Awaiting the restore is
  // what keeps a relaunch from firing one listMessages per inbox row while the
  // live subscriptions are still fighting for the same server.
  ensureHydrated(id)
    .then((restored) => {
      if (restored) {
        syncedCount.set(id, serverCount);
        return null;
      }
      return convex.query(api.conversations.listMessages, {
        conversation_id: id as Id<"conversations">,
        paginationOpts: { numItems: rows, cursor: null },
      });
    })
    .then((res: any) => {
      if (!res) return;
      const page = res?.page;
      // Don't clobber a window the user opened (or IDB restored) meanwhile —
      // the live tail owns it from that point on.
      if (Array.isArray(page) && page.length > 0 && (useInboxStore.getState().messages[id]?.length ?? 0) === 0) {
        // listMessages is DESC (newest-first); the store holds ASC.
        useInboxStore.getState().setMessages(id, [...page].reverse(), {
          hasMoreAbove: !res.isDone,
          initialized: true,
        });
        syncedCount.set(id, serverCount);
      }
    })
    .catch((err: unknown) => { console.warn("[inboxWarm] cold warm failed", { id, err }); })
    .finally(() => inFlight.delete(id));
}

function runRow(convex: ConvexClient, id: string) {
  inFlight.add(id);
  rowTried.add(id);
  convex.query(api.conversations.getConversation, { conversation_id: id as Id<"conversations">, limit: 1 })
    .then((data: any) => {
      if (data) useInboxStore.getState().seedSession(sessionRowFromConversation(id, data));
    })
    .catch((err: unknown) => { console.warn("[inboxWarm] row warm failed", { id, err }); })
    .finally(() => inFlight.delete(id));
}

function runDelta(convex: ConvexClient, action: Extract<WarmAction, { kind: "delta" }>) {
  const { id, serverCount } = action;
  inFlight.add(id);
  readForward(convex, id, action.after)
    .then(() => syncedCount.set(id, serverCount))
    .catch((err: unknown) => { console.warn("[inboxWarm] delta warm failed", { id, err }); })
    .finally(() => inFlight.delete(id));
}

function runDeepen(convex: ConvexClient, action: Extract<WarmAction, { kind: "deepen" }>) {
  inFlight.add(action.id);
  fetchOlderPage(convex, action.id, action.rows)
    .catch((err: unknown) => { console.warn("[inboxWarm] deepen failed", { id: action.id, err }); })
    .finally(() => inFlight.delete(action.id));
}

/**
 * Every row a click, a jump or a reveal can land on, in warm priority: the
 * decision queue (it leads the inbox panel, and each of its rows opens the
 * asking session's transcript, often a teammate's or a worker's that is in no
 * inbox), then the rendered list, then the rest of the inbox in both scopes,
 * then every role's standing session, then favorites, then the newest rows of
 * the team activity feed. A collapsed section, a chip, the favorites shelf or
 * the other scope hides rows from the render without taking them out of the
 * inbox, and a role's standing session files behind its role card or on the
 * org page; opening any of them must find a warm row. Rows behind the show-old
 * fold stay out: they outnumber the in-memory cap.
 */
export function warmOrder(st: ReturnType<typeof useInboxStore.getState>): { id: string; session?: InboxSession; needsRow?: boolean }[] {
  const order: { id: string; session?: InboxSession; needsRow?: boolean }[] = [];
  const byId = new Map<string, (typeof order)[number]>();
  const add = (id: string, session?: InboxSession, needsRow?: boolean) => {
    const held = byId.get(id);
    if (held) {
      if (needsRow) held.needsRow = true;
      return;
    }
    const entry = { id, session, needsRow };
    byId.set(id, entry);
    order.push(entry);
  };
  for (const item of decisionQueueOf(st)) add(item.conversationId, st.sessions[item.conversationId], !st.sessions[item.conversationId]);
  // Sessions someone pointed the viewer at (a chat line to them, a
  // notification): the next click is likely one of these.
  for (const id of addressedSessionIds(st)) add(id, st.sessions[id], !st.sessions[id]);
  for (const s of renderedOrder(st)) add(String(s._id), s);
  // Membership without the focus rule: the open conversation is warm anyway,
  // and asking per focused id gave placement a new memo slot on every switch,
  // two whole placements per switch spent only on warming.
  for (const s of inboxMemberRows(st, null)) add(String(s._id), s);
  // A role's standing session needs its row, and the row needs is_anchor:
  // placement files a standing session hidden by it, so a copy seeded without
  // it (before seeds carried it) shows as an active card until refetched.
  for (const role of windowOrgTree(st)?.roles ?? []) {
    const id = role.standing?.conversation_id && String(role.standing.conversation_id);
    if (id) add(id, st.sessions[id], !st.sessions[id]?.is_anchor);
  }
  for (const s of Object.values(st.sessions)) if (s.standing_role_id) add(String(s._id), s, !s.is_anchor);
  // A favorite outside the inbox may have no store row at all (the shelf
  // draws a placeholder for it).
  for (const fav of st.favorites ?? []) if (fav?._id) add(String(fav._id), st.sessions[fav._id], !st.sessions[fav._id]);
  for (const rows of Object.values(st.feedConversations ?? {})) {
    for (const row of (rows ?? []).slice(0, WARM_FEED_ROWS)) if (row?._id) add(String(row._id), st.sessions[row._id] ?? row);
  }
  return order;
}

/** The Convex ids of the sessions addressed to the viewer (lib/addressedRefs),
 *  newest first. A short id the store cannot place is resolved once on the
 *  server (resolveShortSessionRef), and joins on the pass after it lands. */
export function addressedSessionIds(st: ReturnType<typeof useInboxStore.getState>): string[] {
  const ids: string[] = [];
  for (const ref of addressedRefsOf(st)) {
    const id = sessionIdOfRef(st, ref);
    if (id) ids.push(id);
  }
  return ids;
}

const shortSessionIds = new Map<string, string | null>();
let pendingShortRefs: string[] = [];

function sessionIdOfRef(st: ReturnType<typeof useInboxStore.getState>, ref: AddressedRef): string | null {
  if (isConvexId(ref.id)) {
    const type = ref.type ?? entityTypeInStore(st, ref.id);
    return type === "session" ? ref.id : null;
  }
  if (ref.type !== "session") return null;
  const held = findEntityInStore(st, "session", ref.id)?._id;
  if (held) return String(held);
  const resolved = shortSessionIds.get(ref.id);
  if (resolved === undefined) pendingShortRefs.push(ref.id);
  return resolved ?? null;
}

function resolveShortSessionRefs(convex: ConvexClient) {
  const refs = [...new Set(pendingShortRefs)];
  pendingShortRefs = [];
  for (const short of refs) {
    if (shortSessionIds.has(short)) continue;
    shortSessionIds.set(short, null);
    convex.query(api.conversations.webGet, { short_id: short })
      .then((row: any) => {
        if (!row?._id) return;
        shortSessionIds.set(short, String(row._id));
        // Nothing else in the store moves when the answer lands.
        warmVisibleSessions(convex);
      })
      .catch(() => { shortSessionIds.delete(short); });
  }
}

// The decision queue the inbox panel draws (useDecisionQueue), rebuilt only
// when one of its inputs changed identity.
let queueMemo: { deps: unknown[]; queue: ReturnType<typeof buildDecisionQueue> } | null = null;
function decisionQueueOf(st: ReturnType<typeof useInboxStore.getState>) {
  const inFlight = pendingSendIdsOf(st, Date.now());
  const deps: unknown[] = [st.sessionDecisions, st.sessions, st.questionResolutions, st.currentUser?._id, [...inFlight].sort().join(",")];
  if (queueMemo && deps.every((d, i) => d === queueMemo!.deps[i])) return queueMemo.queue;
  const queue = buildDecisionQueue(st.sessionDecisions, st.sessions, st.questionResolutions, st.currentUser?._id as string | undefined, inFlight);
  queueMemo = { deps, queue };
  return queue;
}

// The rendered order, recomputed only when what it is drawn from moved: the
// placement (its per-row map keeps its identity while no row changed bucket)
// and the view's own inputs. It only sets warm priority, so an order that
// shifted inside a bucket waits for the next structural change; the rows
// themselves are read from the store on every pass.
let renderedMemo: { placements: unknown; view: string; deps: unknown[]; order: InboxSession[] } | null = null;
function renderedOrder(st: ReturnType<typeof useInboxStore.getState>): InboxSession[] {
  const { placements } = placeInboxRows(st, { focusedId: st.currentSessionId ?? null });
  const view = visualOrderViewSig(st);
  const deps: unknown[] = [st.bucketAssignments, st.buckets, st.collapsedSections, st.favorites, st.plans, st.scheduleNavSets, st.recentFreezeOrder, st.orgTree, st.clientState.ui];
  const m = renderedMemo;
  if (m && m.placements === placements && m.view === view && deps.every((d, i) => d === m.deps[i])) return m.order;
  const order = st.visualOrder();
  renderedMemo = { placements, view, deps, order };
  return order;
}

/** Snapshot the inbox into planner rows, in warm priority. */
export function warmRowsFromState(st: ReturnType<typeof useInboxStore.getState>): WarmRow[] {
  const rows: WarmRow[] = [];
  for (const { id, session, needsRow } of warmOrder(st)) {
    if (!isConvexId(id)) continue;
    const msgs = st.messages[id];
    const storedCount = msgs?.length ?? 0;
    rows.push({
      id,
      // The base list omits message_count (fast_fields_in_overlay); the store
      // row is where the overlay has merged the exact value.
      // A row fetch is tried once (rowTried), then the row's own count rules,
      // whatever came back.
      serverCount: needsRow && !rowTried.has(id) ? null : st.sessions[id]?.message_count ?? session?.message_count ?? 0,
      storedCount,
      hasMoreAbove: st.pagination[id]?.hasMoreAbove ?? false,
      newestTs: storedCount > 0 ? msgs[storedCount - 1].timestamp : null,
      rereadFrom: rereadAnchor(msgs, st.sessions[id]?.agent_type ?? (session as any)?.agent_type),
      syncedCount: syncedCount.get(id),
      inFlight: inFlight.has(id),
    });
  }
  return rows;
}

// The on-screen set is what message eviction protects (evictInactiveMessages).
// Change-guarded so an identical pass allocates nothing and wakes no subscriber;
// ephemeral state, so a raw set is the right write.
function publishProtectedIds(st: ReturnType<typeof useInboxStore.getState>, rows: WarmRow[]) {
  const prev = st.warmProtectedIds;
  if (prev.size === rows.length && rows.every((r) => prev.has(r.id))) return;
  useInboxStore.setState({ warmProtectedIds: new Set(rows.map((r) => r.id)) });
}

/** Roles' threads read at a time: each read walks megabytes on the server. */
const MAX_CLEAN_WARMS = 2;
let cleanWarms = 0;
const cleanTried = new Set<string>();

/** A role that reads as a clean chat opens on the rows that chat draws
 *  (lib/cleanThreadCache), which its raw tail rarely holds. Read once per page
 *  life for each one no visit has read yet. */
function warmCleanThreads(convex: ConvexClient, st: ReturnType<typeof useInboxStore.getState>, rows: WarmRow[]): void {
  const clean = new Set(Object.values((st as any).anchors ?? {}).flatMap((a: any) => (a?.clean_chat && a.conversation_id ? [String(a.conversation_id)] : [])));
  if (!clean.size) return;
  for (const { id, serverCount } of rows) {
    if (cleanWarms >= MAX_CLEAN_WARMS) return;
    if (!clean.has(id) || !serverCount || cleanTried.has(id) || cleanThreadOf(id)) continue;
    cleanTried.add(id);
    cleanWarms++;
    void warmCleanThread((query, args) => convex.query(query, args), id)
      .catch((err: unknown) => { console.warn("[inboxWarm] clean thread warm failed", { id, err }); })
      .finally(() => { cleanWarms--; warmVisibleSessions(convex); });
  }
}

/** One warm pass over what is on screen. Idempotent and cheap when caught up:
 *  visualOrder is memoized on the placement inputs, and every row already at
 *  its tier depth plans to nothing. */
export function warmVisibleSessions(convex: ConvexClient): void {
  const st = useInboxStore.getState();
  const rows = warmRowsFromState(st);
  resolveShortSessionRefs(convex);
  publishProtectedIds(st, rows);
  const plan = planWarm(rows);
  lastPass = { at: Date.now(), planned: plan.length, kinds: plan.map((a) => a.kind) };
  warmCleanThreads(convex, st, rows);
  for (const action of plan) {
    if (action.kind === "row") runRow(convex, action.id);
    else if (action.kind === "cold") runCold(convex, action);
    else if (action.kind === "deepen") runDeepen(convex, action);
    else runDelta(convex, action);
  }
}

/** Store changes coalesce into one warm pass at most this often. */
export const WARM_COALESCE_MS = 750;
/** A pass waits for a pause in typing, but never longer than this. */
const WARM_MAX_DEFER_MS = 3_000;

// What a pass reads, as signatures: a row's place and membership (its
// structural signature) and the fields warmRowsFromState plans from; each
// conversation's cached tail; whether older pages remain. A heartbeat or a
// streamed token in some other field changes none of them and schedules
// nothing.
const warmSessionsSig = makeCollectionSig<InboxSession>((s) => `${sessionStructuralSig(s)}|${s.message_count ?? ""}|${s.is_anchor ? 1 : 0}|${s.agent_type ?? ""}`);
const warmMessagesSig = makeCollectionSig<{ timestamp?: number }[] | undefined>((m) => (m ? `${m.length}|${m[m.length - 1]?.timestamp ?? ""}` : null));
const warmPaginationSig = makeCollectionSig<{ hasMoreAbove?: boolean } | undefined>((p) => (p?.hasMoreAbove ? "1" : "0"));
// An ask opening or closing changes which conversations the queue holds.
const warmDecisionsSig = makeCollectionSig<{ status?: string; conversation_id?: string }>((d) => (d.status === "pending" ? String(d.conversation_id) : null));

type WarmInputs = Pick<ReturnType<typeof useInboxStore.getState>, "sessions" | "messages" | "pagination" | "sessionDecisions" | "favorites" | "feedConversations" | "liveInboxIds" | "teamInboxIds" | "orgTree" | "notifications" | "chatMessages" | "chatChannels" | "currentUser">;
const feedIdsSig = (feeds: Record<string, any[]> | undefined) =>
  Object.values(feeds ?? {}).map((rows) => (rows ?? []).slice(0, WARM_FEED_ROWS).map((r) => r?._id).join(",")).join("|");
const warmInputsChanged = (a: WarmInputs, b: WarmInputs) =>
  (a.sessions !== b.sessions && warmSessionsSig(a.sessions) !== warmSessionsSig(b.sessions))
  || (a.messages !== b.messages && warmMessagesSig(a.messages) !== warmMessagesSig(b.messages))
  || (a.pagination !== b.pagination && warmPaginationSig(a.pagination) !== warmPaginationSig(b.pagination))
  || (a.sessionDecisions !== b.sessionDecisions && warmDecisionsSig(a.sessionDecisions) !== warmDecisionsSig(b.sessionDecisions))
  || a.favorites !== b.favorites
  || (a.feedConversations !== b.feedConversations && feedIdsSig(a.feedConversations) !== feedIdsSig(b.feedConversations))
  || ((a.notifications !== b.notifications || a.chatMessages !== b.chatMessages || a.chatChannels !== b.chatChannels)
    && addressedRefsSig(addressedRefsOf(a)) !== addressedRefsSig(addressedRefsOf(b)))
  || a.liveInboxIds !== b.liveInboxIds || a.teamInboxIds !== b.teamInboxIds || a.orgTree !== b.orgTree;

/**
 * Keep the rendered rows warm in THIS window for as long as it lives. The pass
 * is driven by the store, not by whichever feeder happened to write: every
 * window holds its own message cache (messages never replicate), and a
 * follower window mounts no feeders at all, so a pass tied to them never ran
 * there and every session it opened (or dismissed onto) loaded cold. Any change
 * to the rows, their messages, or the view that orders them schedules one
 * coalesced pass, which waits for a pause in typing.
 *
 * One loop per window however many places mount it (the per-window layout
 * mount and the sync hooks both do); the last stop ends it.
 */
let loopRefs = 0;
let stopLoop: (() => void) | null = null;

export function startWarmLoop(convex: ConvexClient): () => void {
  // Messages never replicate between windows, so a window that never draws a
  // transcript has no use for a warm cache of its own.
  if (!windowDrawsTranscripts()) return () => {};
  loopRefs++;
  if (!stopLoop) stopLoop = runWarmLoop(convex);
  else warmVisibleSessions(convex);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--loopRefs === 0) {
      stopLoop?.();
      stopLoop = null;
    }
  };
}

function runWarmLoop(convex: ConvexClient): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelQuiet: (() => void) | null = null;
  let pending = false;
  // A window nobody can see (minimized, behind another desktop, the desktop's
  // warm spare) warms nothing; showing it runs the pass it missed.
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  let missed = false;
  const schedule = () => {
    if (hidden()) { missed = true; return; }
    if (pending) return;
    pending = true;
    timer = setTimeout(() => {
      timer = null;
      // whenInputQuiet runs the pass synchronously when nobody is typing, so
      // `pending` (not the returned cancel) is what says a pass is queued.
      cancelQuiet = whenInputQuiet(() => {
        pending = false;
        if (hidden()) { missed = true; return; }
        warmVisibleSessions(convex);
      }, WARM_MAX_DEFER_MS);
    }, WARM_COALESCE_MS);
  };
  const onVisibility = () => {
    if (hidden() || !missed) return;
    missed = false;
    schedule();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  const unsubscribe = useInboxStore.subscribe((st, prev) => {
    if (warmInputsChanged(st, prev) || visualOrderViewSig(st) !== visualOrderViewSig(prev)) schedule();
  });
  if (hidden()) missed = true;
  else warmVisibleSessions(convex);
  return () => {
    unsubscribe();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    if (timer !== null) clearTimeout(timer);
    cancelQuiet?.();
    timer = null;
    cancelQuiet = null;
    pending = false;
  };
}

// Dev console access (same convention as window.__inboxStore): the last pass
// and the shared in-flight/synced maps, for verifying the loop in a browser.
// NODE_ENV (not import.meta.env.DEV): this module reaches the Expo bundle
// through useSyncCore, and Hermes cannot parse `import.meta`; both Vite and
// Metro statically replace NODE_ENV.
declare const process: { env: { NODE_ENV?: string } };
let lastPass: { at: number; planned: number; kinds: string[] } | null = null;
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  (window as any).__inboxWarm = { get lastPass() { return lastPass; }, inFlight, syncedCount };
}
