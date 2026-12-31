// A counting semaphore: `run` holds one of `limit` slots for the length of
// `fn`, and callers past the limit wait in arrival order. Bounds work that
// fans out from one tick (image uploads, transcript primes) so a burst of N
// requests never means N buffers in flight. A `front` caller waits ahead of
// the queue instead: a live request must not sit behind a fleet replay. A
// caller whose `hurry` signal has fired, before it asks or while it queues,
// runs at once over the limit: a person is waiting on it.

export type Semaphore = {
  run<T>(fn: () => Promise<T>, opts?: { front?: boolean; hurry?: AbortSignal }): Promise<T>;
  /** How many callers are queued for a slot right now. */
  waiting(): number;
};

export function countingSemaphore(limit: number): Semaphore {
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (front: boolean, hurry?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      if (active < limit || hurry?.aborted) {
        active++;
        resolve();
        return;
      }
      const grant = () => {
        hurry?.removeEventListener("abort", jump);
        active++;
        resolve();
      };
      const jump = () => {
        waiters.splice(waiters.indexOf(grant), 1);
        grant();
      };
      hurry?.addEventListener("abort", jump);
      if (front) waiters.unshift(grant);
      else waiters.push(grant);
    });
  const release = (): void => {
    active--;
    if (active < limit) waiters.shift()?.();
  };
  const run = async <T>(fn: () => Promise<T>, opts?: { front?: boolean; hurry?: AbortSignal }): Promise<T> => {
    await acquire(opts?.front === true, opts?.hurry);
    try {
      return await fn();
    } finally {
      release();
    }
  };
  return { run, waiting: () => waiters.length };
}
