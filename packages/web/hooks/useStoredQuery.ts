import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { useInboxStore } from "../store/inboxStore";
import { answerKey, answerScope, dropAnswer, heldAnswer, keepAnswer } from "../lib/queryAnswers";
import { pinDetailRows } from "../lib/detailRows";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";
import { useCallback } from "react";

// How a surface reads a query that feeds no collection of its own: the answer
// is kept in the store (`queryAnswers`, on disk and capped), so the next time
// anything asks the same question, in this visit or after a reload, it paints
// on the first frame and the live answer replaces it.
//
// `data` is undefined only while nothing has ever answered this question on
// this device. `live` says the server answered since this mounted: a surface
// that also holds the row in a collection takes that row over an answer that
// is not live yet, and a surface that acts on an answer (starts a generation,
// asks for a refetch) acts only on a live one. `error` is set only when there
// is nothing to paint instead.
//
// A `null` answer is the server saying there is nothing here for this viewer.
// It removes the held answer, unless the socket is not signed in yet: that
// null is a stranger's.
//
// `keep: false` leaves the answer out of the store, for a caller whose row
// already lives in a collection.
export function useStoredQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: { breakAfterMs?: number; keep?: boolean },
): { data: FunctionReturnType<Query> | undefined; live: boolean; error: Error | undefined; retry: () => void } {
  const { data: answer, error, retry } = useQueryNoThrow(query, args, opts?.breakAfterMs ? { breakAfterMs: opts.breakAfterMs } : undefined);
  const signedIn = useServerAuthenticated();
  const scope = useInboxStore(answerScope);
  const key = args === "skip" ? null : answerKey(scope, query, args as Record<string, unknown>);
  const keep = opts?.keep !== false;

  const settled = answer !== undefined && (answer !== null || signedIn);
  // Read only until the live answer is in hand, so keeping it wakes nobody.
  const held = useInboxStore((s) => (key && !settled ? heldAnswer(key, s) : undefined)) as FunctionReturnType<Query> | undefined;

  useConvexSync(
    settled && key ? answer : undefined,
    useCallback((value: FunctionReturnType<Query>) => {
      if (!key) return;
      if (value === null) dropAnswer(key);
      else if (keep) keepAnswer(key, value);
    }, [key, keep]),
  );
  useWatchEffect(() => (key && keep ? pinDetailRows("queryAnswers", [key]) : undefined), [key, keep]);

  const data = settled ? answer : held ?? answer;
  return { data, live: settled, error: data === undefined ? error : undefined, retry };
}
