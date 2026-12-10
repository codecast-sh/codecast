import { useCallback, useMemo, useState } from "react";
import { useQueries, type RequestForQueries } from "convex/react";
import { getFunctionName } from "convex/server";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { convexToJson, type Value } from "convex/values";

import { useWatchEffect } from "./useWatchEffect";
// Returned (as a stable instance — consumers may use it in memo deps) when the
// circuit breaker drops a subscription that never resolved. Renders through the
// same error paths as a terminal server error.
export const queryCircuitOpenError = new Error(
  "Query did not resolve within the deadline; subscription dropped."
);

// Drop-in useQuery that returns terminal server errors instead of throwing them
// during render. convex's useQuery is useQueries plus a re-throw — a query that
// fails with a non-retryable error (e.g. searchConversations exceeding the
// backend's syscall budget, ct-37627) crashes the subscribing component into
// its ErrorBoundary. Use this for queries where a server failure should degrade
// the feature, not unmount the surface (search panels, optional enrichment).
//
// breakAfterMs (opt-in) adds a circuit breaker for the OTHER failure class:
// errors convex considers retryable (InternalServerError under backend
// saturation) are never surfaced — the client silently re-sends the query
// forever, and on the self-hosted backend each failed execution closes the
// shared websocket (1011), degrading every live subscription in the app every
// few seconds. If the query hasn't resolved within the deadline, we UNSUBSCRIBE
// it (that's what actually stops the re-send loop) and return
// queryCircuitOpenError. The breaker re-arms when the args change.
//
// remember (opt-in) keeps the newest answers in memory, keyed by query and
// args, and hands one back while the same query is subscribing again: a search
// typed a second time, or the palette reopened on it, paints at once and the
// live answer replaces it when it lands. See rememberedResult.
//
// A backend timeout ("Function execution timed out", the 3s cap a stalled
// host hits on every query at once, ct-108262) is terminal to Convex but not
// to us: the same query answers fine once the stall passes, and nothing else
// re-sends it, so a feeder whose data rarely changes (org.roles) would stay
// errored and stale until a reload. The hook re-subscribes by itself after a
// timeout, backing off 2s, 4s, 8s, 16s, then every 30s, and returns the
// stall's FIRST error until a good answer lands, so a caller that reports
// errors (useFeederError) sees one stall, not one error per retry. Any other
// terminal error (a validator, a missing function) is never retried.
//
// retry() re-subscribes the same query: it drops the subscription for one
// render (so the client forgets the terminal result) and re-adds it, and it
// re-arms the breaker. A surface that shows the error can offer it as its
// "try again".
const REMEMBER_MAX = 60;
const remembered = new Map<string, unknown>();
/** Test seam: forgets every remembered answer (the sim resets memos between windows). */
export function _resetRememberedResults(): void {
  remembered.clear();
}
const STALL_FIRST_RETRY_MS = 2_000;
const STALL_MAX_RETRY_MS = 30_000;
/** A query that hit the backend's execution time cap: transient, worth sending again. */
export function isBackendTimeoutError(e: unknown): e is Error {
  return e instanceof Error && /Function execution timed out/i.test(e.message ?? "");
}
export function stallRetryDelayMs(attempt: number): number {
  return Math.min(STALL_FIRST_RETRY_MS * 2 ** attempt, STALL_MAX_RETRY_MS);
}
const argsKey = (args: Record<string, Value>) => JSON.stringify(convexToJson(args));

/** The answer a `remember` subscription last got for these args, if any. */
export function rememberedResult<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query>,
): FunctionReturnType<Query> | undefined {
  return remembered.get(`${getFunctionName(query)}:${argsKey(args as Record<string, Value>)}`) as FunctionReturnType<Query> | undefined;
}

export function useQueryNoThrow<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: { breakAfterMs?: number; remember?: boolean },
): { data: FunctionReturnType<Query> | undefined; error: Error | undefined; retry: () => void } {
  const skip = args === "skip";
  const queryName = getFunctionName(query);
  // Key the memo on serialized args, not object identity: useQueries treats a
  // fresh record object as a whole new query set and re-subscribes mid-render
  // (React "too many re-renders"). Mirrors convex's own useQuery internals.
  const argsJson = argsKey(skip ? {} : (args as Record<string, Value>));
  const key = `${queryName}:${argsJson}`;
  const [brokenKey, setBrokenKey] = useState<string | null>(null);
  const [pausedKey, setPausedKey] = useState<string | null>(null);
  const broken = !skip && brokenKey === key;
  const paused = !skip && pausedKey === key;
  const subscribed = !skip && !broken && !paused;
  const queries = useMemo<RequestForQueries>(
    () => (subscribed ? { value: { query, args: args as Record<string, Value> } } : ({} as RequestForQueries)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [argsJson, queryName, subscribed],
  );
  const results = useQueries(queries);
  const live = subscribed ? results.value : undefined;
  const loading = subscribed && live === undefined;
  const remember = !!opts?.remember;
  if (remember && live !== undefined && !(live instanceof Error)) {
    remembered.delete(key);
    remembered.set(key, live);
    if (remembered.size > REMEMBER_MAX) remembered.delete(remembered.keys().next().value!);
  }
  const value = loading && remember ? remembered.get(key) : live;

  // The pause lasts one commit: useQueries (above) has already dropped the
  // subscription by the time this effect runs, so the next render re-adds it.
  useWatchEffect(() => {
    if (paused) setPausedKey(null);
  }, [paused]);
  const retry = useCallback(() => {
    setBrokenKey(null);
    setPausedKey(key);
  }, [key]);

  // The stall: the first timeout for this key and how many retries it took.
  const [stall, setStall] = useState<{ key: string; error: Error; attempt: number } | null>(null);
  const stalled = stall?.key === key ? stall : null;
  const timedOut = isBackendTimeoutError(value) ? value : undefined;
  useWatchEffect(() => {
    if (!timedOut) return;
    if (!stalled) setStall({ key, error: timedOut, attempt: 0 });
    const timer = setTimeout(() => {
      setStall((s) => (s && s.key === key ? { ...s, attempt: s.attempt + 1 } : s));
      retry();
    }, stallRetryDelayMs(stalled?.attempt ?? 0));
    return () => clearTimeout(timer);
  }, [key, timedOut, stalled?.attempt, retry]); // eslint-disable-line react-hooks/exhaustive-deps
  const answered = value !== undefined && !timedOut;
  useWatchEffect(() => {
    if (answered && stalled) setStall(null);
  }, [answered, stalled]);

  const breakAfterMs = opts?.breakAfterMs;
  useWatchEffect(() => {
    if (!breakAfterMs || !loading) return;
    const timer = setTimeout(() => setBrokenKey(key), breakAfterMs);
    return () => clearTimeout(timer);
  }, [key, loading, breakAfterMs]);

  if (broken) return { data: undefined, error: queryCircuitOpenError, retry };
  if (stalled && !answered) return { data: undefined, error: stalled.error, retry };
  if (value instanceof Error) return { data: undefined, error: value, retry };
  return { data: value, error: undefined, retry };
}
