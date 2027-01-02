// A feeder's subscription, held live or read on a clock. useSyncCollection is built on it; a feeder that applies its
// answer by hand (useSyncTasks' working agents) uses it directly.
import { useRef, useState } from "react";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { useInboxStore } from "../store/inboxStore";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

type ClockedRead = { of: string; answer: unknown };

/**
 * The `every` clock: `resting` while an answer is in hand and its time is not up. An answer counts only for the account
 * it arrived in, and a refusal (`null`) never rests, so a caller the server does not know yet keeps asking.
 */
function useReadClock(every: number | undefined, args: unknown, stamp: string | undefined) {
  const account = useInboxStore((s) => (every ? `${s.syncLogFloorEpoch}|${s.currentUser?._id ?? ""}` : ""));
  const of = `${account}|${every ? `${JSON.stringify(args)}|${stamp ?? ""}` : ""}`;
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

/**
 * `data` is what the subscription holds now (undefined while it rests), `answer` the last one in hand. With `every`, the
 * subscription goes after each answer and asks again that many milliseconds later; without it, it stays live. A `stamp`
 * (a cheap live mark of what the answer is made of) ends the rest at once when it changes. Nothing is
 * asked until the server has confirmed the caller ("skip" is also how a caller says it has no scope yet).
 */
export function useClockedQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  opts?: { every?: number; stamp?: string; breakAfterMs?: number },
) {
  const authSettled = useServerAuthSettled();
  const clock = useReadClock(opts?.every, args, opts?.stamp);
  const { data, error, retry } = useQueryNoThrow(query, authSettled && !clock.resting ? args : "skip", opts?.breakAfterMs ? { breakAfterMs: opts.breakAfterMs } : undefined);
  useClockLanding(opts?.every, clock, data);
  return { data, answer: data === undefined ? clock.answer : data, error, retry };
}
