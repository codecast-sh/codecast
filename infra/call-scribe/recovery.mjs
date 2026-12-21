import { setTimeout as delay } from "node:timers/promises";

// The queue waits for the same sequence number to settle. A response lost
// after a successful save is safe because the backend rejects duplicate seqs.
export async function sendTurn(send, closed, wait = delay) {
  const delays = [400, 1200];
  for (let attempt = 0; ; attempt++) {
    if (closed()) return;
    try {
      return await send();
    } catch (error) {
      if (attempt === delays.length) throw error;
      await wait(delays[attempt]);
    }
  }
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
