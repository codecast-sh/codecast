/**
 * A `cast check` that waits says so while it waits (ct-113213). Its waits (a
 * pass in flight, a place in the queue, a lock, another host's run) each print
 * one line when they begin and can then last many minutes. A change run's
 * Verify streams its stderr, and the runner notes a station that prints
 * nothing for 30 minutes, which people read as a hang and cancel. So after
 * every `everyMs` with nothing said, this prints how long the check has run
 * and the last thing it said it was doing. A check that still goes quiet is
 * stuck in a call that never yields, which is itself the finding.
 */

export const HEARTBEAT_MS = 5 * 60_000;

export interface Clock {
  now: () => number;
  every: (fn: () => void, ms: number) => { stop: () => void };
}

const realClock: Clock = {
  now: Date.now,
  every: (fn, ms) => {
    const t = setInterval(fn, ms);
    // Never what keeps a finished check alive.
    t.unref?.();
    return { stop: () => clearInterval(t) };
  },
};

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))}m`;

export function quietHeartbeat(print: (line: string) => void, opts: { everyMs?: number; clock?: Clock } = {}) {
  const everyMs = opts.everyMs ?? HEARTBEAT_MS;
  const clock = opts.clock ?? realClock;
  const began = clock.now();
  let lastAt = began;
  let last = "";
  const tick = () => {
    const now = clock.now();
    if (now - lastAt < everyMs) return;
    const doing = last.trim().replace(/\s+/g, " ").slice(0, 240);
    print(`still checking, ${minutes(now - began)} in, nothing new for ${minutes(now - lastAt)}${doing ? `: ${doing}` : ""}`);
    lastAt = now;
  };
  // Looked at more often than it speaks, so a beat comes within a little of its due time.
  const timer = clock.every(tick, Math.min(everyMs, 30_000));
  return {
    /** Anything the check printed: the wait it names, or a result. */
    said: (line: string) => { last = line; lastAt = clock.now(); },
    tick,
    stop: () => timer.stop(),
  };
}
