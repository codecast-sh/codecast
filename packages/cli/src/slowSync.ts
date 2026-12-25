// Reports for synchronous work that held the event loop.
//
// A blocked loop is a blocked loop: timers, delivery and heartbeats all wait
// whether the loop is inside a child process or inside a filesystem walk.
// Sync spawns were timed through proc.ts from the start; sync filesystem work
// (tree walks, whole file reads, sqlite opens) was never timed, and it is the
// larger of the two on a machine with tens of thousands of transcripts. One
// sink and one message shape serve both, so the log report and the freeze
// SLO read them the same way.

export type SlowSyncTag = "SLOW-SYNC-SPAWN" | "SLOW-SYNC-FS" | "SPAWN-TIMEOUT" | "WORKER-ENV-DROPPED" | "KEYCHAIN-LOCKED";

export const SLOW_SYNC_SPAWN_MS = 1_000;
// Filesystem work is finer grained than a spawn: one walk of the transcript
// tree is ~50ms warm, so anything past this is the disk being contended.
export const SLOW_SYNC_FS_MS = 250;

let slowSyncSink: ((message: string) => void) | null = null;

export function setSlowSyncSink(sink: ((message: string) => void) | null): void {
  slowSyncSink = sink;
}

// Tests lower the filesystem threshold to zero so a sync walk of a small
// fixture still reports: the report is then the proof that a call ran on the
// loop at all, not a measure of how long it took.
let slowSyncFsThresholdMs = SLOW_SYNC_FS_MS;
export function setSlowSyncFsThresholdForTests(ms: number | null): void {
  slowSyncFsThresholdMs = ms ?? SLOW_SYNC_FS_MS;
}

/**
 * A child the daemon had to kill on its timeout. Not a loop hold (the call was
 * async), but the same reader wants to know: a wedged keychain or launchctl
 * call otherwise fails quietly and the tick that made it stops for good.
 */
export function reportSpawnTimeout(name: string, detail: string, timeoutMs: number): void {
  try {
    slowSyncSink?.(`[SPAWN-TIMEOUT] ${name} killed after ${timeoutMs}ms: ${detail}`);
  } catch {}
}

/** A keychain call skipped because the login keychain is locked, reported when
 *  the lock state changes rather than per call: the ticks that make them run
 *  every 30 seconds. */
export function reportKeychainLock(locked: boolean): void {
  try {
    slowSyncSink?.(locked
      ? "[KEYCHAIN-LOCKED] the login keychain is locked or unavailable. Skipping keychain calls"
      : "[KEYCHAIN-LOCKED] the login keychain is available again. Resuming keychain calls");
  } catch {}
}

/**
 * A probe the worker protocol could not carry, once per process.
 *
 * Here for the reason SPAWN-TIMEOUT is: not itself a loop hold, but how one
 * starts. An unroutable probe does not fail, it runs on the daemon's own loop
 * — the hold this file exists to name. Once, because the cause is usually the
 * environment, which does not change under a running process (ct-49915).
 */
let unroutableProbeReported = false;
export function reportUnroutableProbe(operation: string, args: string[], options: unknown): void {
  if (unroutableProbeReported) return;
  unroutableProbeReported = true;
  try {
    const env = (options as { env?: Record<string, unknown> } | null)?.env;
    const keys = env ? Object.keys(env).length : 0;
    slowSyncSink?.(`[WORKER-ENV-DROPPED] ${operation} ${args.join(" ").slice(0, 120)} cannot be carried to a worker (${keys} env entries); this probe and every later one runs on the daemon loop`);
  } catch {}
}

export function resetUnroutableProbeReportForTests(): void {
  unroutableProbeReported = false;
}

/**
 * Run `fn` and, when it held the loop for `thresholdMs` or longer, report it
 * through the sink. Reports in `finally`, so a throwing `fn` is still named.
 * `detail` is lazy so a report that never fires costs no string building.
 */
export function timeSync<T>(
  tag: SlowSyncTag,
  thresholdMs: number,
  name: string,
  detail: string | (() => string),
  fn: () => T,
): T {
  const startedAt = performance.now();
  try {
    return fn();
  } finally {
    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs >= thresholdMs && slowSyncSink) {
      try {
        const d = typeof detail === "function" ? detail() : detail;
        slowSyncSink(`[${tag}] ${name} blocked the event loop ${Math.round(elapsedMs)}ms: ${d}`);
      } catch {}
    }
  }
}

export function timeSyncFs<T>(name: string, detail: string | (() => string), fn: () => T): T {
  return timeSync("SLOW-SYNC-FS", slowSyncFsThresholdMs, name, detail, fn);
}

/** How long each step of a chain of awaits took: `read 0.4s, git 6.1s`. */
export function stepTimes(now: () => number = Date.now): { mark: (step: string) => void; summary: () => string } {
  let last = now();
  const steps: string[] = [];
  return {
    mark: (step) => { const at = now(); steps.push(`${step} ${((at - last) / 1000).toFixed(1)}s`); last = at; },
    summary: () => steps.join(", "),
  };
}
