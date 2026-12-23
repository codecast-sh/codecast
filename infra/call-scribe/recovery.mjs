import { setTimeout as delay } from "node:timers/promises";

// A speaker's lane waits for the same sequence number to settle. A response lost
// after a successful save is safe because the backend rejects duplicate seqs.
export async function sendTurn(send, closed, wait = delay, now = () => performance.now()) {
  const deadline = now() + 60_000;
  let backoff = 400;
  while (!closed()) {
    try {
      return await send();
    } catch (error) {
      const remaining = deadline - now();
      if (remaining <= 0) throw error;
      await wait(Math.min(backoff, remaining));
      if (now() >= deadline) throw error;
      backoff = Math.min(5000, backoff * 2);
    }
  }
}

// Each speaker's turns go out in order, and no speaker waits for another.
// close() lets turns already added keep trying for that long.
export function outbox(fail) {
  const lanes = new Map();
  let until = Infinity;
  return {
    add(speaker, send) {
      const lane = lanes.get(speaker) ?? Promise.resolve();
      lanes.set(speaker, lane.then(() => sendTurn(send, () => performance.now() >= until)).catch(fail));
    },
    close(ms) { until = performance.now() + ms; },
    settled: () => Promise.all(lanes.values()),
  };
}

// Count the entire round trip against the remaining server lease. Missing
// a poll leaves the existing timer running, even when the next fetch hangs.
export function lease(stop, timers = globalThis) {
  let timer;
  function cancel() { timers.clearTimeout(timer); }
  return {
    cancel,
    renew(remaining, roundTrip) {
      cancel();
      timer = timers.setTimeout(stop, Math.max(0, remaining - roundTrip));
    },
  };
}
