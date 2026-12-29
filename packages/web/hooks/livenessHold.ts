// THE LIVENESS HOLD — when the device cannot know its liveness facts are
// current, placement reads them at the last moment they were (store
// livenessHeldAt) until a fresh read lands.
//
// A running session's heartbeat window reaches only a minute or two ahead, and
// the inbox evaluates it against the clock. A launch from cache, a suspension
// (a phone in the background, a laptop asleep) or a dropped socket leaves the
// facts as they were while the clock moves on, so every running row slid into
// Needs You until the subscription caught up (phone 8, web 4, 2026-10-26).
// The hold keeps each row where it last was, the sync indicator shows, and one
// round-trip read (`_probe`: never the subscription's possibly pre-sleep
// cache) started after the latest hold releases it.

/** A coarse tick later than this after the previous one means the process was suspended. */
export const LIVENESS_SUSPEND_GAP_MS = 40_000;
/** The same for a hidden page: Chrome runs a hidden tab's timers about once a
 *  minute, later under load, so a shorter gap there is throttling, not sleep. */
export const LIVENESS_HIDDEN_SUSPEND_GAP_MS = 150_000;

/** The latest heartbeat the cached facts carry: about when they were last refreshed. */
export function cachedFactsAsOf(sessions: Record<string, { last_heartbeat?: number | null } | undefined>, now: number): number | null {
  let at: number | null = null;
  for (const id in sessions) {
    const beat = sessions[id]?.last_heartbeat;
    if (typeof beat === "number" && beat <= now && (at === null || beat > at)) at = beat;
  }
  return at;
}

export type LivenessHoldIO = {
  now: () => number;
  /** Store reads and the two transitions. */
  hydrated: () => boolean;
  sessions: () => Record<string, { last_heartbeat?: number | null } | undefined>;
  heldAt: () => number | null;
  holdSeq: () => number;
  hold: (at: number) => void;
  release: (seq: number) => void;
  /** One fresh read of the liveness overlay, applied; resolves false when nothing was applied. */
  probe: (signal: AbortSignal) => Promise<boolean>;
  connected: () => boolean;
  /** Whether the page is hidden (its timers throttled); absent where timers are never throttled. */
  hidden?: () => boolean;
  /** Subscriptions; each returns its unsubscribe. */
  onTick: (fn: () => void) => () => void;
  onConnection: (fn: () => void) => () => void;
  onWake: (fn: () => void) => () => void;
  onStore: (fn: () => void) => () => void;
};

export function startLivenessHold(io: LivenessHoldIO): () => void {
  let lastAlive = io.now();
  let aliveHidden = io.hidden?.() ?? false;
  let booted = false;
  let probing: AbortController | null = null;
  let startedAt = 0;
  const firstDeadlineMs = 30_000;
  let deadlineMs = firstDeadlineMs;

  const cancelProbe = () => {
    const previous = probing;
    probing = null;
    previous?.abort();
  };

  const probe = () => {
    if (probing || io.heldAt() == null || !io.connected()) return;
    const seq = io.holdSeq();
    const controller = new AbortController();
    startedAt = io.now();
    probing = controller;
    io.probe(controller.signal).then(
      (applied) => {
        if (probing !== controller) return;
        probing = null;
        deadlineMs = firstDeadlineMs;
        if (applied) io.release(seq);
        // A hold placed while this read was in flight wants a read of its own.
        if (io.heldAt() != null && io.holdSeq() !== seq) probe();
      },
      () => {
        if (probing === controller) probing = null;
      },
    );
  };
  const hold = (at: number) => {
    io.hold(at);
    probe();
  };

  // Launch from cache: the facts are as old as their latest heartbeat.
  const boot = () => {
    if (booted || !io.hydrated()) return;
    booted = true;
    const at = cachedFactsAsOf(io.sessions(), io.now());
    if (at !== null) hold(at);
  };

  // Facts are current up to the last moment the process ran with a socket.
  const check = () => {
    const now = io.now();
    const gap = aliveHidden ? LIVENESS_HIDDEN_SUSPEND_GAP_MS : LIVENESS_SUSPEND_GAP_MS;
    // A watch can stay silent through reconnect. Give a connected read two
    // normal ticks, then replace it without releasing the cached snapshot.
    const suspended = now - lastAlive > gap;
    if (!io.connected() || suspended) {
      cancelProbe();
      deadlineMs = firstDeadlineMs;
    } else if (probing && now - startedAt >= deadlineMs) {
      // Give a slow server more time on subsequent attempts.
      deadlineMs = Math.min(deadlineMs * 2, 120_000);
      cancelProbe();
    }
    if (suspended) hold(lastAlive);
    else if (!io.connected() && io.heldAt() == null) hold(lastAlive);
    if (io.connected()) {
      lastAlive = now;
      aliveHidden = io.hidden?.() ?? false;
    }
    probe();
  };

  const offStore = io.onStore(() => {
    boot();
    if (booted) offStore();
  });
  boot();
  if (booted) offStore();
  const offs = [io.onTick(check), io.onConnection(check), io.onWake(check)];
  // Stopping ends the only reader that can release a hold, so the hold goes
  // with it. A window boots as sync host and holds from its cache, then the
  // election demotes it and stops this; a hold left behind froze that
  // follower's placement clock and every session that ran since read as
  // Working until a reload.
  return () => {
    offStore();
    for (const off of offs) off();
    cancelProbe();
    if (io.heldAt() != null) io.release(io.holdSeq());
  };
}
