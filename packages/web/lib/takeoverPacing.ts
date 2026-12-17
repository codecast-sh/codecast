// The first answers after a sync-host takeover, one at a time (ct-112518).
//
// A follower promoted to sync host mounts every global feeder at once
// (HostFeeders), and each one's first answer is a full snapshot applied
// through syncTable. Landed together they made one long task: the surviving
// tab froze for seconds while its person was reading and clicking. The
// promoted window already holds those rows through replication, so nothing
// about them is urgent. For a while after the takeover, each apply waits its
// turn in one queue: one per macrotask, so input runs between any two, and
// each waits for a pause in typing (lib/inputQuiet.ts), never past its cap.
// A cold start or a solo window never begins pacing: it has nothing to show
// until its feeders answer, so they apply at once as before.
import { msUntilInputQuiet, TYPING_QUIET_MS } from "./inputQuiet";

/** How long after a takeover a feeder's answer is paced. */
export const TAKEOVER_PACE_MS = 15_000;
/** The longest one queued apply waits for a pause in typing. */
export const TAKEOVER_MAX_DEFER_MS = 1_500;

type Item = { run: () => void; due: number; cancelled: boolean };
const queue: Item[] = [];
let pacingUntil = Number.NEGATIVE_INFINITY;
let draining = false;

/** A follower holding a full replica just took the host role. */
export function beginTakeoverPacing(): void {
  pacingUntil = Date.now() + TAKEOVER_PACE_MS;
}

/** Whether an apply now joins the queue: within the pace window, or behind applies still queued (so one feed's answers keep their order). */
export function takeoverPacing(): boolean {
  return Date.now() < pacingUntil || queue.some((i) => !i.cancelled);
}

/** Run `apply` now, or in its turn while pacing. Returns a cancel. */
export function paceTakeoverApply(apply: () => void): () => void {
  if (!takeoverPacing()) {
    apply();
    return () => {};
  }
  const item: Item = { run: apply, due: Date.now() + TAKEOVER_MAX_DEFER_MS, cancelled: false };
  queue.push(item);
  if (!draining) {
    draining = true;
    setTimeout(step, 0);
  }
  return () => { item.cancelled = true; };
}

function step(): void {
  while (queue.length && queue[0].cancelled) queue.shift();
  const item = queue[0];
  if (!item) {
    draining = false;
    return;
  }
  const wait = msUntilInputQuiet(TYPING_QUIET_MS);
  const left = item.due - Date.now();
  if (wait > 0 && left > 0) {
    setTimeout(step, Math.min(wait, left));
    return;
  }
  queue.shift();
  try {
    item.run();
  } catch (e) {
    console.error("[takeover] a paced apply failed", e);
  }
  setTimeout(step, 0);
}

/** The sim's seam: each browser window takes over at its own moment, so it keeps its own pace window. */
export function __takeoverPacingSimSlots() {
  type Slots = { pacingUntil: number };
  return {
    fresh: (): Slots => ({ pacingUntil: Number.NEGATIVE_INFINITY }),
    get: (): Slots => ({ pacingUntil }),
    set: (s: Slots): void => { pacingUntil = s.pacingUntil; },
  };
}

/** For tests: forget the pace window and anything queued. */
export function resetTakeoverPacingForTests(): void {
  queue.length = 0;
  pacingUntil = Number.NEGATIVE_INFINITY;
  draining = false;
}
