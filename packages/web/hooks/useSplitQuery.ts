import { useRef, useState } from "react";
import { useAuthToken } from "@convex-dev/auth/react";
import { useConvex, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { httpQuery } from "../lib/httpQuery";
import { queryWithSignal } from "../lib/queryWithSignal";
import { useInboxStore } from "../store/inboxStore";
import { cacheRows, heldHash, heldHashes, livenessMapOf, rebuildRows, unpackWireMap, type SplitCache } from "@codecast/shared/contracts/inboxSplit";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

// The live inbox queries in their split wire form (shared/contracts/inboxSplit):
// the subscription carries the recent rows and a hash over the rest, and this
// feeder rebuilds the whole result before any applier sees it. The store, the
// appliers and the convergence contract therefore see exactly the payload the
// unsplit query returns; only the bytes on the wire change.

export type SplitKind = "list" | "liveness";

// Per query: the rows earlier results carried. Transport state, like Convex's
// own result cache, never read by a surface. A stale or foreign row cannot leak
// through: every rebuild is checked against the server's hash.
type SplitRow = { id: string; hash: string; row: unknown };
type Held = {
  cache: SplitCache<any>;
  /** Settles once the rows saved by an earlier launch are in the cache. */
  restored: Promise<void>;
  /** The row object last handed to storage, per id. */
  saved: Map<string, unknown>;
  saveTimer: ReturnType<typeof setTimeout> | null;
};

/** Where held rows outlive the process. The native app sets one (its SQLite
 *  cache), so a relaunch rebuilds its first split result from disk instead of
 *  downloading the whole inbox and hashing every row again. */
export type SplitPersistence = {
  load(name: string): Promise<SplitRow[]>;
  save(name: string, upserts: SplitRow[], removes: string[]): void;
};
let persistence: SplitPersistence | null = null;
export function setSplitPersistence(p: SplitPersistence | null): void {
  persistence = p;
}

// Hot rows change with every push, so writes are batched.
const SAVE_EVERY_MS = 30_000;

const held = new Map<string, Held>();
function heldFor(name: string): Held {
  let h = held.get(name);
  if (h) return h;
  const cache: SplitCache<any> = new Map();
  const saved = new Map<string, unknown>();
  const restored = (persistence?.load(name) ?? Promise.resolve([])).then((rows) => {
    for (const { id, hash, row } of rows) {
      saved.set(id, row);
      if (!cache.has(id)) cache.set(id, { row, hash });
    }
  }, () => {});
  held.set(name, (h = { cache, restored, saved, saveTimer: null }));
  return h;
}
function cacheFor(name: string): SplitCache<any> {
  return heldFor(name).cache;
}

/** Queue a write of what the cache gained or lost since the last one. */
function noteHeldChanged(name: string): void {
  const h = heldFor(name);
  if (!persistence || h.saveTimer) return;
  h.saveTimer = setTimeout(() => {
    h.saveTimer = null;
    const upserts: SplitRow[] = [];
    const removes: string[] = [];
    for (const [id, entry] of h.cache) {
      const { row } = entry;
      if (h.saved.get(id) === row) continue;
      upserts.push({ id, hash: heldHash(entry)!, row });
      h.saved.set(id, row);
    }
    for (const id of h.saved.keys()) if (!h.cache.has(id)) removes.push(id);
    for (const id of removes) h.saved.delete(id);
    if (upserts.length || removes.length) persistence?.save(name, upserts, removes);
  }, SAVE_EVERY_MS);
}

/** Rebuild from the cache, and once more after the saved rows are restored. */
async function rebuildHeld(kind: SplitKind, value: any, name: string): Promise<any | null> {
  const h = heldFor(name);
  const rebuilt = rebuildSplitPayload(kind, value, h.cache);
  if (rebuilt || !value?.split) return rebuilt;
  await h.restored;
  return rebuildSplitPayload(kind, value, h.cache);
}

// A server that predates the split argument rejects it; the feeder then
// subscribes to the whole result for the rest of the page, as before.
const unsupported = new Set<string>();
const rejects = (e: unknown, field: RegExp) => { const said = String((e as any)?.message ?? e); return field.test(said) && /ArgumentValidationError|extra field/i.test(said); };
const rejectsSplit = (e: unknown) => rejects(e, /split/);

/** The whole result a split value stands for, or null when the cache cannot vouch for its cold rows. Unsplit values pass through. Pure; unit-tested. */
export function rebuildSplitPayload(kind: SplitKind, value: any, cache: SplitCache<any>): any | null {
  if (!value?.split) return value;
  if (kind === "list") {
    const rows = rebuildRows({ ids: value.ids, hot: value.hot.map((r: any) => [String(r._id), r]), cold_hash: value.cold_hash }, cache);
    return rows && { sessions: rows.map(([, r]) => r), hidden_count: value.hidden_count, truncated: value.truncated };
  }
  const rows = rebuildRows({ ids: value.ids, hot: Object.entries(unpackWireMap(value.hot, value.hot_more) ?? {}), cold_hash: value.cold_hash }, cache);
  return rows && { liveness: Object.fromEntries(rows), projection: value.projection };
}

/** Hold the rows of a whole (unsplit) result, so the next split value can be rebuilt from them. */
export function seedSplitCache(kind: SplitKind, whole: any, cache: SplitCache<any>): void {
  if (kind === "list") cacheRows(cache, (whole?.sessions ?? []).map((r: any) => [String(r._id), r]));
  else cacheRows(cache, Object.entries(livenessMapOf(whole) ?? {}));
}

/** What `value`'s cold rows are held as, for a server to send only those that differ. */
function haveFor(kind: SplitKind, value: any, cache: SplitCache<any>): string[] {
  if (!value?.split) return [];
  const hot = kind === "list" ? value.hot.map((r: any) => String(r._id)) : Object.keys(unpackWireMap(value.hot, value.hot_more) ?? {});
  return heldHashes(value, new Set(hot), cache);
}

/**
 * The whole result now, when the cache cannot vouch for a cold row of `value`. It says which versions it holds and gets
 * the rows that differ: one changed cold row used to download the whole list, 8 MB four times a minute on the largest
 * account (2027-01-01). Everything travels only when nothing is held, a row changed hands meanwhile, or the server
 * refuses `have`.
 */
async function readWhole(kind: SplitKind, name: string, value: any, ask: (form: Record<string, unknown>) => Promise<any>): Promise<any> {
  const cache = cacheFor(name);
  const have = haveFor(kind, value, cache);
  const refusesHave = `${name}:have`;
  if (have.length && !unsupported.has(refusesHave)) {
    try {
      const whole = rebuildSplitPayload(kind, await ask({ split: true, have }), cache);
      noteHeldChanged(name);
      if (whole) return whole;
    } catch (e) {
      if (rejects(e, /\bhave\b/)) unsupported.add(refusesHave);
    }
  }
  const whole = await ask({});
  seedSplitCache(kind, whole, cache);
  noteHeldChanged(name);
  return whole;
}

/**
 * A one-shot read of a split-capable query's whole result (the recovery
 * polls). It asks for the split form and rebuilds it from the subscription's
 * cache, so a quiet inbox's poll moves the recent rows, not the whole list;
 * readWhole covers a cold row the cache cannot vouch for.
 * `_probe` keeps each read a fresh round trip, never the live cache.
 */
export async function querySplitWhole(
  convex: Pick<ConvexReactClient, "watchQuery">,
  query: FunctionReference<"query">,
  args: Record<string, any>,
  kind: SplitKind,
  signal: AbortSignal,
): Promise<any> {
  const name = getFunctionName(query);
  const ask = (form: Record<string, unknown>) => queryWithSignal(convex, query, { ...args, ...form, _probe: Date.now() } as any, signal);
  if (unsupported.has(name)) return ask({});
  const value = await ask({ split: true });
  const rebuilt = await rebuildHeld(kind, value, name);
  noteHeldChanged(name);
  return rebuilt ?? readWhole(kind, name, value, ask);
}

/**
 * The whole result a split push stands for when the cache cannot vouch for its
 * cold rows (first load, or one changed): rebuild with the rows saved by the
 * last launch, else read what it lacks (readWhole). Null when there is nothing to
 * deliver (a failed fetch; the subscription's next push retries) or a newer
 * push superseded this one.
 *
 * A superseded fetch still seeds the cache. Pushes arrive every second or two
 * on a busy account, and a phone downloads the whole result slower than that:
 * when a cancelled fetch was thrown away, every push started a fetch the next
 * push cancelled, the cache never filled, and the replica's liveness facts
 * froze, so heartbeat deadlines lapsed locally and rows fell into Needs You
 * (phone 8, web 4, 2026-10-26). Seeding is safe: every rebuild is checked
 * against the server's hash.
 */
export async function settleSplitPush(
  convex: Pick<ConvexReactClient, "query">,
  query: FunctionReference<"query">,
  args: Record<string, any>,
  kind: SplitKind,
  value: any,
  superseded: () => boolean,
): Promise<any | null> {
  const name = getFunctionName(query);
  const restored = await rebuildHeld(kind, value, name);
  noteHeldChanged(name);
  if (superseded()) return null;
  if (restored) return restored;
  try {
    const whole = await readWhole(kind, name, value, (form) => convex.query(query, { ...args, ...form, _probe: Date.now() } as any));
    return superseded() ? null : whole;
  } catch {
    return null;
  }
}

// A large account's live answers come two seconds apart at best, so a short rest must not ask for closer ones.
const BUSY_GAP_MS = 5_000;

// A read over HTTP that has not answered by now hands over to the subscription.
const HTTP_READ_DEADLINE_MS = 20_000;

/**
 * A subscription that gives way to single reads while its answers come close together. An answer that differs from the
 * last one and follows it within two rests (five seconds at least) lets go of the subscription. From then on the query
 * is read once over HTTP every `rest` ms, until a read finds nothing new and the subscription takes over again. The
 * first change after a quiet spell still arrives at once. New args start over, and never draw the last ones' answer.
 * Without `rest` it is useQueryNoThrow.
 *
 * Reads, not a subscription asked for again: the server starts the next run of a live query before it hears that the
 * client let go, and answers nothing else on the socket until that run ends. Asking again cost the largest account two
 * runs for each answer and put live status 4 to 7 s behind (2027-01-02).
 */
export function useRestingQuery(query: FunctionReference<"query">, args: Record<string, any> | "skip", rest: number | undefined) {
  const [resting, setResting] = useState(false);
  const [held, setHeld] = useState<{ of: string; value: unknown } | null>(null);
  const last = useRef<{ of: string; value: unknown; at: number; rested: boolean } | null>(null);
  const skip = args === "skip";
  const of = rest && !skip ? JSON.stringify(args) : "";
  const sub = useQueryNoThrow(query, skip || resting ? "skip" : (args as any));
  const url = useConvex()?.url;
  const token = useAuthToken();
  const account = useInboxStore((s) => (rest ? `${s.syncLogFloorEpoch}|${s.currentUser?._id ?? ""}` : ""));
  const ask = useRef({ query, args, url, token });
  ask.current = { query, args, url, token };

  useWatchEffect(() => {
    if (!rest) return;
    if (skip) {
      last.current = null;
      setHeld(null);
      setResting(false);
      return;
    }
    if (last.current && last.current.of !== of) {
      last.current = null;
      setResting(false);
    }
    const value = sub.data;
    const prev = last.current;
    if (value === undefined || value === prev?.value) return;
    const now = Date.now();
    if (prev?.rested && JSON.stringify(value) === JSON.stringify(prev.value)) {
      last.current = { of, value, at: now, rested: false };
      return;
    }
    // After a rest, a different answer is enough: a large account takes seconds to answer, which is no quiet spell.
    const busy = !!prev && (prev.rested || now - prev.at < Math.max(2 * rest, BUSY_GAP_MS));
    last.current = { of, value, at: now, rested: busy };
    setHeld({ of, value });
    if (busy) setResting(true);
  }, [rest, skip, of, sub.data]);

  useWatchEffect(() => {
    if (!rest || !resting) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    // `last` stays rested, so the subscription's first answer is handed on only when it says something new.
    const goLive = () => { if (!over) setResting(false); };
    const read = async () => {
      const { query, args, url, token } = ask.current;
      if (!url || !token || args === "skip") return goLive();
      timer = setTimeout(() => { goLive(); over = true; }, HTTP_READ_DEADLINE_MS);
      const value = await httpQuery(query, args, token, url).catch(() => undefined);
      clearTimeout(timer);
      if (over) return;
      if (value === undefined || JSON.stringify(value) === JSON.stringify(last.current?.value)) return goLive();
      last.current = { of, value, at: Date.now(), rested: true };
      setHeld({ of, value });
      timer = setTimeout(read, rest);
    };
    timer = setTimeout(read, rest);
    return () => { over = true; clearTimeout(timer); };
  }, [rest, resting, account, of]);

  return { data: rest ? (held?.of === of ? (held.value as any) : undefined) : sub.data, error: sub.error };
}

/** useQueryNoThrow for a split-capable inbox query: returns the whole result, rebuilt. `rest`: see useRestingQuery. */
export function useSplitQueryNoThrow<Q extends FunctionReference<"query">>(
  query: Q,
  args: Record<string, any> | "skip",
  kind: SplitKind,
  opts?: { rest?: number },
): { data: any; error: Error | undefined } {
  const name = getFunctionName(query);
  const convex = useConvex();
  const [, rerender] = useState(0);
  const skip = args === "skip";
  const splitOn = !skip && !unsupported.has(name);
  const sub = useRestingQuery(query, args === "skip" ? "skip" : splitOn ? { ...args, split: true } : args, opts?.rest);
  const [data, setData] = useState<any>(undefined);

  useWatchEffect(() => {
    if (splitOn && sub.error && rejectsSplit(sub.error)) {
      unsupported.add(name);
      rerender((n) => n + 1);
    }
  }, [splitOn, sub.error, name]);

  useWatchEffect(() => {
    const value = sub.data;
    // A window that stops feeding lets its last answer go, so it cannot hand it on when it feeds again.
    if (skip) return setData(undefined);
    if (value === undefined) return;
    const cache = cacheFor(name);
    const rebuilt = rebuildSplitPayload(kind, value, cache);
    if (rebuilt) {
      setData(rebuilt);
      noteHeldChanged(name);
      return;
    }
    let cancelled = false;
    void settleSplitPush(convex, query, args, kind, value, () => cancelled).then((whole) => {
      if (whole !== null && !cancelled) setData(whole);
    });
    return () => {
      cancelled = true;
    };
    // `args` is a constant per caller; its JSON is what the subscription keys on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub.data, skip, kind, name, convex]);

  return { data: args === "skip" ? undefined : splitOn ? data : sub.data, error: splitOn && sub.error && rejectsSplit(sub.error) ? undefined : sub.error };
}
