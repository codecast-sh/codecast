import { MAX_DEADLINE_MS } from './protocol.js';
import { currentTranscriptDeadline, transcriptDeadline } from './transcriptDeadline.js';
export { currentTranscriptDeadline };

// How long this process's event loop has stood still: a synchronous stretch of
// its own, or a machine too loaded to run it. A deadline meant to bound work
// must not count that time. On a host at load 150 the loop froze for 10 to 40
// seconds at a time, and every transcript pass in flight then expired without
// having been given the time to do anything.
const BEAT_MS = 500;
const FROZEN_AFTER_MS = 1_000;

// hrtime, not performance.now: both stop while the machine is suspended.
const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;
let beat: ReturnType<typeof setInterval> | null = null;
let lastSeen = 0;
let frozen = 0;

/** Milliseconds this loop has stood still since the first call. Only differences between two calls mean anything. */
export function loopFrozenMs(): number {
  const now = monotonicMs();
  if (!beat) {
    beat = setInterval(loopFrozenMs, BEAT_MS);
    beat.unref?.();
  } else if (now - lastSeen > FROZEN_AFTER_MS) frozen += now - lastSeen - BEAT_MS;
  lastSeen = now;
  return frozen;
}

/** A timeout that fires after `ms` of time this loop was able to run in. */
export function loopTimeout(fire: () => void, ms: number): { clear: () => void } {
  let counted = loopFrozenMs();
  let timer: ReturnType<typeof setTimeout>;
  const arm = (wait: number) => {
    timer = setTimeout(() => {
      const now = loopFrozenMs(), owed = now - counted;
      counted = now;
      if (owed >= 1) arm(Math.ceil(owed)); else fire();
    }, wait);
    timer.unref?.();
  };
  arm(Math.ceil(ms));
  return { clear: () => clearTimeout(timer) };
}

export class IngestCancelled extends Error {}
export class IngestDeadlineExceeded extends Error {}
export class IngestDeadline {
  readonly signal: AbortSignal;
  private controller = new AbortController();
  private timer: ReturnType<typeof loopTimeout> | undefined;
  private end = Infinity;
  private abort: () => void;
  // Set when the transaction that owns this deadline has returned. Timers and
  // detached promises armed inside the scope keep its AsyncLocalStorage
  // context forever, so without this a loop first armed during an ingest
  // (the fleet heartbeat flush) inherited a deadline that expired minutes
  // later and failed every call it made from then on.
  disposed = false;
  // The clock leaves out the time the loop stood still (loopFrozenMs).
  constructor(private timeoutMs = MAX_DEADLINE_MS, private parentSignal?: AbortSignal, private clock = () => performance.now() - loopFrozenMs()) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_DEADLINE_MS) throw new Error('invalid ingest deadline');
    this.signal = this.controller.signal;
    this.abort = () => this.controller.abort(parentSignal?.reason instanceof IngestDeadlineExceeded ? parentSignal.reason : new IngestCancelled('ingest stopped'));
    parentSignal?.addEventListener('abort',this.abort,{once:true});
    if (parentSignal?.aborted) this.abort();
    this.restart();
  }
  /** The full budget again, from now. */
  restart(): void {
    this.pause();
    this.end = this.clock() + this.timeoutMs;
    this.timer = loopTimeout(() => this.controller.abort(new IngestDeadlineExceeded('ingest transaction deadline')),this.timeoutMs);
  }
  /** Stop counting until restart(): the transaction is waiting for its turn, holding nothing half done. */
  pause(): void {
    this.timer?.clear();
    this.end = Infinity;
  }
  remaining(): number {
    this.check();
    return Math.max(1,Math.ceil(this.end-this.clock()));
  }
  check(): void {
    if (this.signal.aborted) throw this.signal.reason;
    if (this.clock() >= this.end) {
      const error = new IngestDeadlineExceeded('ingest transaction deadline');
      this.controller.abort(error);
      throw error;
    }
  }
  dispose(): void {
    this.disposed = true;
    this.timer?.clear();
    this.parentSignal?.removeEventListener('abort',this.abort);
  }
}
export const checkTranscriptDeadline = () => currentTranscriptDeadline()?.check();
// Run fn with no transcript deadline in scope: for daemon-wide work (a fleet
// timer, a standing loop) that may be armed from inside an ingest but must
// never be bounded by that one transcript's budget.
export const outsideTranscriptDeadline = <T>(fn: () => T): T => transcriptDeadline.exit(fn);
export async function withTranscriptDeadline<T>(run: () => Promise<T>, options: {signal?: AbortSignal; timeoutMs?: number} = {}): Promise<T> {
  const previous = currentTranscriptDeadline();
  if (previous) { previous.check(); return run(); }
  const deadline = new IngestDeadline(options.timeoutMs,options.signal);
  try { return await transcriptDeadline.run(deadline,run); }
  finally { deadline.dispose(); }
}
/** work, or the deadline's reason once it expires or is cancelled, whichever comes first. */
export function untilDeadline<T>(work: Promise<T>, deadline: IngestDeadline): Promise<T> {
  deadline.check();
  return new Promise<T>((resolve,reject) => {
    const abort = () => reject(deadline.signal.reason);
    deadline.signal.addEventListener('abort',abort,{once:true});
    const done = () => deadline.signal.removeEventListener('abort',abort);
    work.then(value => { done(); resolve(value); },error => { done(); reject(error); });
  });
}
export async function waitForTranscriptReservation(before: Promise<void> | undefined, deadline: IngestDeadline): Promise<void> {
  deadline.check();
  if (!before) return;
  await untilDeadline(before,deadline);
  deadline.check();
}
