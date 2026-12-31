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
// retry() re-subscribes the same query: it drops the subscription for one
// render (so the client forgets the terminal result) and re-adds it, and it
// re-arms the breaker. A surface that shows the error can offer it as its
// "try again". Convex keeps one subscription for everyone asking the same
// thing, and keeps the error with it while anyone still holds it, so retry()
// lets go of every holder at once. retryFailedQueries() does that for every
// query now failing: for a surface drawn from several reads.
const failing = new Map<() => void, string>();
export function retryFailedQueries(key?: string): void {
  for (const [ask, of] of [...failing]) if (key === undefined || of === key) ask();
}
const REMEMBER_MAX = 60;
const remembered = new Map<string, unknown>();
/** Test seam: forgets every remembered answer (the sim resets memos between windows). */
export function _resetRememberedResults(): void {
  remembered.clear();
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
  const ask = useCallback(() => {
    setBrokenKey(null);
    setPausedKey(key);
  }, [key]);
  const retry = useCallback(() => {
    ask();
    retryFailedQueries(key);
  }, [ask, key]);
  const failed = broken || value instanceof Error;
  useWatchEffect(() => {
    if (!failed) return;
    failing.set(ask, key);
    return () => { failing.delete(ask); };
  }, [failed, ask, key]);

  const breakAfterMs = opts?.breakAfterMs;
  useWatchEffect(() => {
    if (!breakAfterMs || !loading) return;
    const timer = setTimeout(() => setBrokenKey(key), breakAfterMs);
    return () => clearTimeout(timer);
  }, [key, loading, breakAfterMs]);

  if (broken) return { data: undefined, error: queryCircuitOpenError, retry };
  if (value instanceof Error) return { data: undefined, error: value, retry };
  return { data: value, error: undefined, retry };
}
