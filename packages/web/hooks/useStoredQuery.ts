import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { useInboxStore } from "../store/inboxStore";
import { answerKey, answerScope, dropAnswer, heldAnswer, keepAnswer } from "../lib/queryAnswers";
import { pinDetailRows } from "../lib/detailRows";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useWatchEffect } from "./useWatchEffect";
import { useCallback, useRef, useState } from "react";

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
//
// `once: true` reads the answer and lets the subscription go: for a surface
// that shows a moment, over a query that re-runs on every message of any
// session it lists. New args, a "skip" between, or `once` turned off ask
// again; turned back on, it keeps the newest answer the live one gave.
//
// `every` is `once` on a clock: that many milliseconds after an answer it asks
// again, drawing the answer in hand until the next one lands. For a figure
// that may run a little behind, over a query whose rows move all the time.
export function useStoredQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: { breakAfterMs?: number; keep?: boolean; once?: boolean; every?: number },
): { data: FunctionReturnType<Query> | undefined; live: boolean; error: Error | undefined; retry: () => void } {
  const scope = useInboxStore(answerScope);
  const epoch = useInboxStore((s) => s.syncLogFloorEpoch);
  const key = args === "skip" ? null : answerKey(scope, query, args as Record<string, unknown>);
  const every = opts?.every;
  const once = !!opts?.once || !!every;
  // What `once` read, under the question and the account it was read for.
  const [read, setRead] = useState<{ of: string; answer: FunctionReturnType<Query> } | null>(null);
  const of = key && `${epoch}|${key}`;
  const inHand = read !== null && read.of === of ? read : null;
  // The read whose time is up: a newer one is a new object, so it starts fresh.
  const [old, setOld] = useState<typeof read>(null);
  const due = inHand !== null && old === inHand;
  const done = once && inHand !== null && !due;
  const { data: answer, error, retry } = useQueryNoThrow(query, done ? "skip" : args, opts?.breakAfterMs ? { breakAfterMs: opts.breakAfterMs } : undefined);
  const signedIn = useServerAuthenticated();
  const keep = opts?.keep !== false;

  // An answer is filed under the workspace and account it arrived in. Both can move while it is still in hand, a render
  // or more before the next one replaces it, and it must not be written under the new one's name.
  const place = `${epoch}|${scope}`;
  const arrived = useRef<{ answer: unknown; place: string }>({ answer: undefined, place });
  if (arrived.current.answer !== answer) arrived.current = { answer, place };
  const fromHere = arrived.current.place === place;

  const settled = answer !== undefined && (answer !== null || signedIn);
  // Read only until the live answer is in hand, so keeping it wakes nobody.
  const held = useInboxStore((s) => (key && !settled ? heldAnswer(key, s) : undefined)) as FunctionReturnType<Query> | undefined;

  useConvexSync(
    settled && key && fromHere ? answer : undefined,
    useCallback((value: FunctionReturnType<Query>) => {
      if (!key) return;
      if (value === null) dropAnswer(key);
      else if (keep) keepAnswer(key, value);
    }, [key, keep]),
  );
  useWatchEffect(() => (key && keep ? pinDetailRows("queryAnswers", [key]) : undefined), [key, keep]);

  useWatchEffect(() => {
    if (!of) setRead(null);
    else if (settled && fromHere) setRead(once ? { of, answer: answer as FunctionReturnType<Query> } : null);
  }, [once, settled, of, fromHere, answer]);

  useWatchEffect(() => {
    if (!every || !done) return;
    const timer = setTimeout(() => setOld(inHand), every);
    return () => clearTimeout(timer);
  }, [every, done, inHand]);

  const data = settled ? answer : inHand ? inHand.answer : held ?? answer;
  return { data, live: settled || (once && inHand !== null), error: data === undefined ? error : undefined, retry };
}
