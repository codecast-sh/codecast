import { describe, expect, it } from "bun:test";
import { startLivenessHold, type LivenessHoldIO } from "../livenessHold";
import { HEARTBEAT_ALIVE_MS } from "../../../shared/contracts/agentStatus";

// ct-105384: the sessionsLiveness query failed server-side ("too many system
// operations") on a LIVE socket. The feeder kept serving its cached rows, the
// clock moved past HEARTBEAT_ALIVE_MS, and every running session read Error
// "Agent stopped". Nothing held the facts, because the hold only engaged on a
// launch from cache, a suspension or a dropped socket.
//
// The contract this pins: the hold's IO reports whether the liveness feed is
// currently failing (`feedFailing`), and a failing feed holds the facts at the
// last moment it was healthy, exactly as a dropped socket does, until a fresh
// read is applied.
const T0 = 1_800_000_000_000;
const TICK_MS = 15_000;

function rig() {
  let now = T0;
  let feedFailing = false;
  let heldAt: number | null = null;
  let seq = 0;
  const reads: Array<{ resolve: (applied: boolean) => void; reject: (e: Error) => void }> = [];
  const ticks = new Set<() => void>();
  const io = {
    now: () => now,
    hydrated: () => true,
    sessions: () => ({}),
    heldAt: () => heldAt,
    holdSeq: () => seq,
    hold: (at: number) => {
      heldAt = heldAt == null ? at : Math.min(heldAt, at);
      seq++;
    },
    release: (s: number) => {
      if (s === seq) heldAt = null;
    },
    probe: () => new Promise<boolean>((resolve, reject) => reads.push({ resolve, reject })),
    connected: () => true,
    hidden: () => false,
    feedFailing: () => feedFailing,
    onTick: (fn: () => void) => { ticks.add(fn); return () => { ticks.delete(fn); }; },
    onConnection: () => () => {},
    onWake: () => () => {},
    onStore: () => () => {},
  };
  const stop = startLivenessHold(io as LivenessHoldIO);
  const tick = () => { now += TICK_MS; [...ticks].forEach((fn) => fn()); };
  return {
    stop,
    reads,
    held: () => heldAt,
    now: () => now,
    tick,
    tickFor: (ms: number) => { for (let t = 0; t < ms; t += TICK_MS) tick(); },
    setFeedFailing: (f: boolean) => { feedFailing = f; },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("liveness hold: a failing liveness feed on a live socket (ct-105384)", () => {
  it("holds the facts at the last healthy moment once the feed fails, past the heartbeat window", () => {
    const r = rig();
    r.tickFor(60_000);
    const lastHealthy = r.now();
    r.setFeedFailing(true);
    r.tickFor(HEARTBEAT_ALIVE_MS + 60_000);
    // Without a hold, placement judges the cached heartbeats against the
    // current clock and a running agent reads "Agent stopped".
    expect(r.held()).not.toBeNull();
    expect(r.held()!).toBeLessThanOrEqual(lastHealthy);
  });

  it("stays held while reads keep failing and releases only on an applied read", async () => {
    const r = rig();
    r.tick();
    r.setFeedFailing(true);
    r.tickFor(HEARTBEAT_ALIVE_MS + 60_000);
    expect(r.held()).not.toBeNull();
    // The release probe hits the same failing query.
    expect(r.reads.length).toBeGreaterThan(0);
    r.reads[r.reads.length - 1].reject(new Error("Your request timed out performing too many system operations."));
    await settle();
    r.tick();
    expect(r.held()).not.toBeNull();
    r.reads[r.reads.length - 1].resolve(false);
    await settle();
    r.tick();
    expect(r.held()).not.toBeNull();
    // The feed recovers: an applied read (every read still outstanding
    // answers) releases the hold.
    r.setFeedFailing(false);
    r.tick();
    for (let round = 0; round < 3 && r.held() != null; round++) {
      for (const read of r.reads.splice(0)) read.resolve(true);
      await settle();
    }
    expect(r.held()).toBeNull();
  });

  it("guard: a healthy feed on a live socket never holds, so a truly stale heartbeat still reads stopped", () => {
    const r = rig();
    r.tickFor(HEARTBEAT_ALIVE_MS * 3);
    expect(r.held()).toBeNull();
    expect(r.reads.length).toBe(0);
  });
});
