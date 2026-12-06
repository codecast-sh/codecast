import { useCallback, useRef, useState, useSyncExternalStore } from "react";

import { useWatchEffect } from "./useWatchEffect";
import { whenInputQuiet } from "../lib/inputQuiet";
// Shared coarse clocks. One interval timer per distinct intervalMs, fanned out to
// every subscriber — so a list of N cards all calling useCoarseNow(30000) costs a
// SINGLE 30s timer, not N. Returns a millisecond timestamp that advances every
// `intervalMs` and re-renders subscribers on each tick.
//
// WHY THIS EXISTS. Live relative times ("idle 3m") and TTL-based reclassification
// must stay fresh as time passes. The lazy way is to let them ride the data
// heartbeat re-renders — but that couples a cosmetic clock to per-row sync churn
// and is exactly why an always-mounted list re-renders on every liveness tick.
// Give the clock its OWN low-frequency timer instead, and gate the data
// subscription on a wake signature (see store/wakeSig.ts). Cosmetic freshness and
// data freshness then scale independently: the list wakes only on structural
// change, the clock ticks every interval regardless.

type Clock = { now: number; listeners: Set<() => void>; timer: ReturnType<typeof setInterval> | null; deferred: (() => void) | null };

// A clock this coarse re-places whole lists on its tick (the inbox's TTLs, the
// digest compare), so while the person is typing its tick waits for a pause,
// never more than TICK_MAX_DEFER_MS. Finer clocks drive countdowns on screen and
// keep their beat.
const DEFER_MIN_INTERVAL_MS = 10_000;
const TICK_MAX_DEFER_MS = 3_000;
const _clocks = new Map<number, Clock>();

function clockFor(intervalMs: number): Clock {
  let c = _clocks.get(intervalMs);
  if (!c) {
    c = { now: Date.now(), listeners: new Set(), timer: null, deferred: null };
    _clocks.set(intervalMs, c);
  }
  return c;
}

// Subscribe a plain listener to the shared clock for `intervalMs` — the same
// fan-out useCoarseNow rides, usable outside React (a store-level loop such as
// the digest compare ticks here instead of owning a private interval). The
// timer starts with the first listener and stops with the last.
export function subscribeCoarseTick(intervalMs: number, listener: () => void): () => void {
  const c = clockFor(intervalMs);
  c.listeners.add(listener);
  if (c.timer === null) {
    const tick = () => {
      c.deferred = null;
      c.now = Date.now();
      c.listeners.forEach((l) => l());
    };
    c.timer = setInterval(() => {
      if (intervalMs < DEFER_MIN_INTERVAL_MS) tick();
      else if (!c.deferred) {
        let ran = false;
        const cancel = whenInputQuiet(() => { ran = true; tick(); }, TICK_MAX_DEFER_MS);
        if (!ran) c.deferred = cancel;
      }
    }, intervalMs);
  }
  return () => {
    c.listeners.delete(listener);
    if (c.listeners.size === 0 && c.timer !== null) {
      clearInterval(c.timer);
      c.timer = null;
      c.deferred?.();
      c.deferred = null;
    }
  };
}

// The clock the inbox places and draws its lists on (the rail, the phone's
// inbox), and what the keyboard order reads through coarseNowOf, so j/k and
// the drawn list judge a time rule (a subagent's producing grace) at one
// instant.
export const INBOX_CLOCK_MS = 15_000;

// The value useCoarseNow(intervalMs) reads now, for code outside React that
// must agree with a list drawn on that clock. An idle clock is brought
// current first, as the hook does.
export function coarseNowOf(intervalMs: number): number {
  const c = clockFor(intervalMs);
  if (c.timer === null) c.now = Date.now();
  return c.now;
}

// Tick every running clock now. For a change the clocks' subscribers must
// re-read at once rather than at the next interval (the liveness hold lifting:
// every placement memo keys on the coarse clock).
export function tickCoarseClocks(): void {
  const now = Date.now();
  for (const c of _clocks.values()) {
    if (c.timer === null) continue;
    c.now = now;
    c.listeners.forEach((l) => l());
  }
}

export function useCoarseNow(intervalMs: number): number {
  const c = clockFor(intervalMs);
  // An idle clock (no listener, so no timer) froze at its last tick, which can
  // be minutes old: a countdown mounted after a quiet spell would open on that
  // stale time. Bring it current before the first read; a running clock is left
  // alone so every subscriber in one tick sees the same value.
  if (c.timer === null) c.now = Date.now();
  // A stable subscribe: a new one each render made React resubscribe on every
  // render, so a clock whose subscribers re-render (each tick, at least) lost
  // its last listener, stopped and restarted its timer, and one restarted
  // sooner than its interval never ticked.
  const subscribe = useCallback((notify: () => void) => subscribeCoarseTick(intervalMs, notify), [intervalMs]);
  return useSyncExternalStore(subscribe, () => c.now, () => c.now);
}

/**
 * A clock that re-renders only when it MATTERS. `sig(now)` projects the clock
 * onto the decisions the caller renders from it (e.g. "is the last activity
 * under 45s old?"); the component re-renders when that projection changes,
 * not on every tick. For an always-mounted, expensive component (the
 * conversation view re-rendered every 10s to recompute three booleans) this
 * turns a periodic full re-render into a re-render at each threshold crossing.
 * The returned `now` is the clock at the last (re)render, so it is at most one
 * threshold crossing stale — exactly what the caller's decisions can tolerate.
 */
export function useNowWhen(sig: (now: number) => string, intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  const sigRef = useRef(sig);
  sigRef.current = sig;
  const renderedSigRef = useRef("");
  renderedSigRef.current = sig(now);
  // Rides the shared clock for intervalMs, so a list of N rows checks its
  // signatures on one timer in one task instead of N unaligned intervals.
  useWatchEffect(() => subscribeCoarseTick(intervalMs, () => {
    const t = Date.now();
    if (sigRef.current(t) !== renderedSigRef.current) setNow(t);
  }), [intervalMs]);
  return now;
}
