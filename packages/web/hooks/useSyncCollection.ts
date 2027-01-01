// THE generic feeder: one live query → one store collection.
//
// Local-first is the law (CLAUDE.md): a surface renders from the store
// synchronously and a live query only FEEDS it. Almost every feeder is the
// same six lines — subscribe, hand each push to syncTable, report readiness —
// so this hook is that shape once, and a new collection needs no hook file of
// its own. Bespoke feeders (a payload that fans out into several tables, a
// cursor to seed, a migration to run) still write their own; this covers the
// common case.
//
// useQueryNoThrow, never useQuery: a feeder mounts inside surfaces that must
// survive its query failing (a client ahead of a deploy, a saturated backend).
// The store keeps its cached rows; the caller gets `error` if it wants to say
// so.
//
// Every feeder here reads authenticated, workspace-scoped data, and the tree
// it mounts in is released on the LOCAL auth signal (offline-safe boot), so
// without a gate a feeder fires its query before the websocket has an
// authenticated identity and the handler's requireUser throws. The gate lives
// here, once, rather than as an `isAuthenticated ? args : "skip"` term in each
// of the ~50 call sites: useServerAuthSettled holds args at "skip" until the
// server has confirmed the caller. A surface that must read for an ANONYMOUS
// visitor (a share link resolving its own token, the community rooms) is not a
// feeder in this sense — it calls useQueryNoThrow itself, as the guest
// conversation path does.
import { useCallback, useRef, useState } from "react";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { getFunctionName } from "convex/server";
import { captureError } from "../lib/analytics";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import type { SyncOpts } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

/**
 * A feeder's terminal error is a fact worth recording even though the surface
 * keeps painting from the cache: the backend's 1s user-code cap on a saturated
 * host, or a client ahead of a deploy, would otherwise fail silently. Reported
 * once per distinct message per feeder — the subscription re-runs on the next
 * data change and the recovery poll re-probes on its own, so the same failure
 * can repeat every few seconds while the host is busy.
 */
export function useFeederError(feeder: string, error: Error | undefined): void {
  const lastRef = useRef<string | null>(null);
  useWatchEffect(() => {
    if (!error) { lastRef.current = null; return; }
    if (lastRef.current === error.message) return;
    lastRef.current = error.message;
    console.warn(`[feeder:${feeder}] query failed; serving the cached rows`, error);
    captureError(error, { feeder });
  }, [feeder, error]);
}

/**
 * Args for a feeder scoped to ONE entity by its Convex id, or "skip" when the
 * id is not a Convex id. A surface can open an entity the server has not named
 * yet: an optimistic session or task stub (a nanoid, a `temp_task_` key), a
 * session reached by its daemon uuid. Its feeders would hand that key to a
 * `v.id(...)` validator, which throws ArgumentValidationError on the server
 * and reports it here for nothing — the row has no linked events, commits or
 * pull requests until it exists. The store's altKey rekey turns the stub into
 * the real id, and the feeder subscribes then.
 */
export function entityIdArgs<K extends string>(field: K, id: string | undefined): Record<K, string> | "skip" {
  return id && isConvexId(id) ? ({ [field]: id } as Record<K, string>) : "skip";
}

export type SyncCollectionOpts<T = any> = {
  /** Pull the rows out of a wrapped payload (`{ artifacts: [...] }`) or reshape
   *  rows that lack `_id` (key them here — syncTable keys by `_id`). */
  select?: (data: T) => any;
  /** Per-call SyncOpts, merged over the registry defaults for this key. A
   *  function reads them off each payload, for a feed whose answer says how
   *  far it is complete (the scope a prune may trust). */
  syncOpts?: SyncOpts | ((data: T) => SyncOpts | undefined);
  /** Each answer is the complete set of the rows this matches: a cached
   *  matching row it lacks is dropped with no tombstone, so the server can
   *  send it again later. The drop reaches disk only for rows keyed by a
   *  client id (idbCollectionDiff.durableDeletes); a Convex-keyed scope needs
   *  pruneAbsentScope. */
  dropAbsent?: (row: any) => boolean;
  /** Batch a hot subscription's pushes into one trailing apply. */
  coalesceMs?: number;
  /** Read on a clock, not held live: after each answer the subscription goes, and that many milliseconds later it asks
   *  again. For rows that may run a little behind, over a query that re-runs far more often than its answer changes. */
  every?: number;
  /** Circuit-break a subscription that never resolves (see useQueryNoThrow). */
  breakAfterMs?: number;
};

export type SyncCollectionResult = {
  /** The first answer has landed. `false` with a populated store is the
   *  ordinary "painting from cache" state, not a loading state. */
  ready: boolean;
  error?: Error;
  /** The server answered `null`: it refused the caller (no access, a team
   *  the viewer left). Not an empty result, and nothing was synced. */
  refused: boolean;
  /** Subscribe again after a terminal error (useQueryNoThrow's own retry). */
  retry: () => void;
  /** The latest answer as the server sent it, for a feeder that checks what its window left out. Never a render source. */
  data?: unknown;
};

/**
 * One push of a feeder into its collection: pull the rows out with `select`
 * and hand them to syncTable. Nothing is synced when there are no rows (the
 * query is loading, or the server refused the caller with `null`).
 */
export function applyCollectionFeed(
  key: string,
  data: any,
  select?: (data: any) => any,
  syncOpts?: SyncCollectionOpts["syncOpts"],
  dropAbsent?: SyncCollectionOpts["dropAbsent"],
): void {
  const rows = select ? select(data) : data;
  if (rows === undefined || rows === null) return;
  const store = useInboxStore.getState();
  if (dropAbsent) {
    const sent = new Set((rows as any[]).map((r) => String(r._id)));
    const cached = ((store as any)[key] ?? {}) as Record<string, any>;
    const gone = Object.keys(cached).filter((id) => !sent.has(id) && dropAbsent(cached[id]));
    if (gone.length) store.dropRows(key, gone);
  }
  store.syncTable(key, rows, typeof syncOpts === "function" ? syncOpts(data) : syncOpts);
}

type ClockedRead = { of: string; answer: unknown };

/**
 * The `every` clock: `resting` while an answer is in hand and its time is not up. An answer counts only for the account
 * it arrived in, and a refusal (`null`) never rests, so a caller the server does not know yet keeps asking.
 */
function useReadClock(every: number | undefined, args: unknown) {
  const account = useInboxStore((s) => (every ? `${s.syncLogFloorEpoch}|${s.currentUser?._id ?? ""}` : ""));
  const of = `${account}|${every ? JSON.stringify(args) : ""}`;
  const [read, setRead] = useState<ClockedRead | null>(null);
  const [old, setOld] = useState<ClockedRead | null>(null);
  const inHand = every && read?.of === of ? read : null;
  const resting = !!inHand && old !== inHand;
  useWatchEffect(() => {
    if (!every || !resting) return;
    const timer = setTimeout(() => setOld(inHand), every);
    return () => clearTimeout(timer);
  }, [every, resting, inHand]);
  return { of, resting, answer: inHand?.answer, setRead };
}

/** Hands the clock each answer the subscription brings. */
function useClockLanding(every: number | undefined, { of, setRead }: ReturnType<typeof useReadClock>, answer: unknown) {
  const arrived = useRef<ClockedRead>({ of, answer: undefined });
  if (arrived.current.answer !== answer) arrived.current = { of, answer };
  const fromHere = arrived.current.of === of;
  useWatchEffect(() => {
    if (every && fromHere && answer !== undefined && answer !== null) setRead({ of, answer });
  }, [every, fromHere, of, answer]);
}

export function useSyncCollection<Query extends FunctionReference<"query">>(
  key: string,
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: SyncCollectionOpts,
): SyncCollectionResult {
  // Held at "skip" until the server has confirmed the caller — see the header.
  // "skip" is the same mechanism a caller uses for a scope it does not have
  // yet, so nothing downstream needs to know why this one is waiting.
  const authSettled = useServerAuthSettled();
  const clock = useReadClock(opts?.every, args);
  const gatedArgs = authSettled && !clock.resting ? args : "skip";
  const { data, error, retry } = useQueryNoThrow(query, gatedArgs, opts?.breakAfterMs ? { breakAfterMs: opts.breakAfterMs } : undefined);
  useClockLanding(opts?.every, clock, data);
  useFeederError(getFunctionName(query), error);
  const select = opts?.select;
  const syncOpts = opts?.syncOpts;
  const dropAbsent = opts?.dropAbsent;
  useConvexSync(
    data,
    useCallback(
      (payload: any) => applyCollectionFeed(key, payload, select, syncOpts, dropAbsent),
      [key, select, syncOpts, dropAbsent],
    ),
    opts?.coalesceMs ? { coalesceMs: opts.coalesceMs } : undefined,
  );
  const answer = data === undefined ? clock.answer : data;
  return { ready: answer !== undefined, error, refused: answer === null, retry, data: answer };
}

/**
 * Rows without a server `_id` (artifacts keyed by slug, devices by device_id):
 * stamp one so the collection machinery keys them. Use inside `select`.
 */
export function keyRowsBy<T extends Record<string, any>>(rows: T[] | undefined | null, field: keyof T): Array<T & { _id: string }> {
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({ ...r, _id: String(r[field]) }));
}
