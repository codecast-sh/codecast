// Whether this window holds a live call: a connected huddle or a meeting
// recording. Anything that would reload the page or restart the app without
// the person asking (a new web build, a stale-chunk recovery, a desktop update
// forced by the version floor) asks here first and waits, because a reload
// drops the call. Three people lost a call that way on 2026-10-05 (cl-137),
// when a desktop release raised the floor mid-call (ct-111015).
//
// This module imports nothing. The call and the recorder each register how to
// tell whether they are live (boot.tsx for the store's call, recorder.ts for
// the recorder), so the reload paths that read it stay as light as boot needs.

type Probe = () => boolean;

const probes = new Set<Probe>();
const watchers = new Set<() => void>();

/** Count `isLive` as a live call from now on. Returns the unregister. */
export function holdReloadsWhile(isLive: Probe): () => void {
  probes.add(isLive);
  return () => { probes.delete(isLive); };
}

/** True while anything registered here says a call is live in this window. */
export function liveCallHere(): boolean {
  for (const probe of probes) {
    try {
      if (probe()) return true;
    } catch {
      // A probe that throws says nothing; the others still count.
    }
  }
  return false;
}

/** A registered source tells watchers its liveness may have changed. */
export function liveCallChanged(): void {
  for (const cb of watchers) cb();
}

export function subscribeLiveCall(cb: () => void): () => void {
  watchers.add(cb);
  return () => { watchers.delete(cb); };
}

export const LIVE_CALL_RECHECK_MS = 5_000;

/**
 * Run `fn` once `isLive()` is false: at once when it already is, otherwise on
 * the first recheck after the call ends. One pending run per caller; returns a
 * cancel.
 */
export function whenNoLiveCall(
  fn: () => void,
  {
    isLive = liveCallHere,
    recheckMs = LIVE_CALL_RECHECK_MS,
    after = (cb: () => void, ms: number): unknown => setTimeout(cb, ms),
    clear = (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>),
  }: {
    isLive?: Probe;
    recheckMs?: number;
    after?: (cb: () => void, ms: number) => unknown;
    clear?: (t: unknown) => void;
  } = {},
): () => void {
  let timer: unknown = null;
  let cancelled = false;
  const attempt = () => {
    timer = null;
    if (cancelled) return;
    if (isLive()) {
      timer = after(attempt, recheckMs);
      return;
    }
    fn();
  };
  attempt();
  return () => {
    cancelled = true;
    if (timer !== null) clear(timer);
    timer = null;
  };
}

/** For tests: forget every registered probe and watcher. */
export function resetLiveCallForTests(): void {
  probes.clear();
  watchers.clear();
}
