// Strain parking and the overload alert's park request: the hibernation pass under machine strain (memory pressure,
// battery) and on a person's request. The pass wiring itself is in daemon.hibernation.test.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IDLE_PARK_REQUEST_FRESH_MS } from "@codecast/shared/contracts";
import { parkIdleSessionsOnRequest, resetHibernationRefusalsForTests, resetIdleParkRequestForTests, runHibernationPass, type HibernationPassIo } from "./daemon.js";
import { MACHINE_STRAIN_FRESH_MS, STRAIN_HIBERNATE_IDLE_MS, type MachineStrain } from "./hibernation.js";
import { NOW, armedLoop, fixture, lifecycleOf, releaseTrackedSessions, type Fixture } from "./test-helpers/hibernationPassFixture.js";

afterEach(releaseTrackedSessions);

describe("strain parking", () => {
  const HOUR = 3600_000;
  const DAYS = 24 * HOUR;
  const pressure: MachineStrain = { pressure: "elevated", onBattery: false, at: NOW };
  const battery: MachineStrain = { pressure: "normal", onBattery: true, at: NOW };
  // Silent for days but spinning: its CPU holds the awake idle clock at zero,
  // which is why the strain bar reads the transcript instead.
  const spinning = { awakeIdleMs: () => 0, transcriptIdleMs: (i: number) => 5 * DAYS + i };

  beforeEach(() => resetHibernationRefusalsForTests());

  test("an idle session on an overloaded Mac is parked, though it is in the inbox and its CPU never rests", async () => {
    const f = fixture({ count: 3, strain: pressure, ...spinning });
    expect(await runHibernationPass(f.io)).toBe(3);
    expect(f.parked).toEqual([f.sessions[2], f.sessions[1], f.sessions[0]]);
  });

  test("an idle session on a Mac running on battery is parked", async () => {
    const f = fixture({ count: 2, strain: battery, ...spinning });
    expect(await runHibernationPass(f.io)).toBe(2);
  });

  test("a machine at ease, on mains, parks nothing and never asks tmux", async () => {
    let asked = false;
    const f = fixture({ count: 5, strain: { pressure: "normal", onBattery: false, at: NOW }, ...spinning });
    const io = { ...f.io, tmuxSessions: async () => { asked = true; return new Map(); } };
    expect(await runHibernationPass(io)).toBe(0);
    expect(asked).toBe(false);
  });

  test("a stale strain reading parks nothing", async () => {
    const f = fixture({ count: 3, strain: { ...pressure, at: NOW - MACHINE_STRAIN_FRESH_MS }, ...spinning });
    expect(await runHibernationPass(f.io)).toBe(0);
  });

  test("a transcript silent for less than the bar stays live", async () => {
    const f = fixture({ count: 2, strain: pressure, transcriptIdleMs: (i) => (i === 0 ? STRAIN_HIBERNATE_IDLE_MS - 60_000 : STRAIN_HIBERNATE_IDLE_MS) });
    expect(await runHibernationPass(f.io)).toBe(1);
    expect(f.parked).toEqual([f.sessions[1]]);
  });

  test("a transcript the daemon cannot read never parks", async () => {
    const f = fixture({ count: 2, strain: pressure, transcriptIdleMs: () => NaN });
    expect(await runHibernationPass(f.io)).toBe(0);
  });

  test("hibernate_strain_idle_ms 0 turns strain parking off", async () => {
    const f = fixture({ count: 2, strain: pressure, strainIdleMs: 0, ...spinning });
    expect(await runHibernationPass(f.io)).toBe(0);
  });

  test("a session with live work is never parked under strain, by the same evidence #169 uses", async () => {
    // Nine sessions silent for days on a strained Mac. Session 0 is the only
    // one with nothing going on; each other holds one kind of live work.
    const f = fixture({
      count: 9,
      maxPerPass: 9,
      strain: pressure,
      ...spinning,
      facts: (i) => (i === 1 ? { status: "working" } : i === 2 ? { status: "waiting" } : i === 3 ? { status: "permission_blocked" } : {}),
      subagentActiveAgoMs: (id) => (id.endsWith("004") ? 60_000 : Infinity),
      attached: (i) => (i === 5 ? 1 : 0),
      lifecycle: (id) => lifecycleOf(id.endsWith("006") ? { hasPendingMessages: true } : id.endsWith("007") ? { loopState: armedLoop(NOW + 600_000) } : {}),
      deliveryActive: (id) => id.endsWith("008"),
    });
    expect(await runHibernationPass(f.io)).toBe(1);
    expect(f.parked).toEqual([f.sessions[0]]);
  });

  test("a process the agent started (a dev server, a background shell) refuses the park", async () => {
    const f = fixture({ count: 1, strain: battery, ...spinning });
    const io = { ...f.io, canReapPidTree: () => false };
    expect(await runHibernationPass(io)).toBe(0);
    expect(f.parked).toEqual([]);
  });
});

// The overload alert's "Park idle sessions": the report answer carries when it
// was pressed, and the daemon parks what strain parking would park, now.
describe("park request from the overload alert", () => {
  const HOUR = 3600_000;
  beforeEach(() => { resetHibernationRefusalsForTests(); resetIdleParkRequestForTests(); });
  afterEach(() => resetIdleParkRequestForTests());

  // A real park takes the pane down, so tmux stops listing it and the next
  // pass does not see it again. The stub park only records.
  const forgetOnPark = (f: Fixture): HibernationPassIo => ({
    ...f.io,
    tmuxSessions: async () => {
      const listed = await f.io.tmuxSessions();
      for (const id of f.parked) listed.delete(`cc-resume-${id}`);
      return listed;
    },
  });

  test("the action parks every idle session, pass after pass, with no strain and no knob on", async () => {
    // Twelve silent sessions: more than one pass may take.
    const f = fixture({ count: 12, transcriptIdleMs: (i) => 5 * HOUR + i });
    expect(await runHibernationPass(forgetOnPark(f))).toBe(0);
    expect(await parkIdleSessionsOnRequest(Date.now(), forgetOnPark(f))).toBe(12);
    expect([...f.parked].sort()).toEqual([...f.sessions].sort());
  });

  test("the action parks no session with live work and none silent for less than the bar", async () => {
    const f = fixture({
      count: 4,
      transcriptIdleMs: (i) => (i === 3 ? HOUR : 5 * HOUR),
      facts: (i) => (i === 1 ? { status: "working" } : {}),
      lifecycle: (id) => lifecycleOf(id.endsWith("002") ? { hasPendingMessages: true } : {}),
    });
    expect(await parkIdleSessionsOnRequest(Date.now(), forgetOnPark(f))).toBe(1);
    expect(f.parked).toEqual([f.sessions[0]]);
  });

  test("one press is acted on once, and an old one not at all", async () => {
    const f = fixture({ count: 2, transcriptIdleMs: () => 5 * HOUR });
    const io = forgetOnPark(f);
    const stale = Date.now() - IDLE_PARK_REQUEST_FRESH_MS - 1;
    expect(await parkIdleSessionsOnRequest(stale, io)).toBeNull();
    expect(f.parked).toEqual([]);
    const pressed = Date.now();
    expect(await parkIdleSessionsOnRequest(pressed, io)).toBe(2);
    expect(await parkIdleSessionsOnRequest(pressed, io)).toBeNull();
  });
});
