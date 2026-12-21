// The probe marker and the launch note: exclusive creation, the stale rule, and a wait that costs a stat when no
// marker is there and is bounded when one will not clear. Clocks, sleeps and pids are injected.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import {
  LAUNCH_NOTE_GRACE_MS,
  PROBE_LIVENESS_BUDGET_MS,
  PROBE_MARKER_STALE_MS,
  PROBE_TIMEOUT_MS,
  holdProbeMarker,
  launchedRecently,
  noteProfileLaunch,
  waitForProbeMarker,
} from "./opencodeProfileProbeMarker.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let root: string;
let marker: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-marker-"));
  pointCodecastDir(path.join(root, "codecast"));
  fs.mkdirSync(opencodeProfileDirs("go").dir, { recursive: true });
  marker = path.join(opencodeProfileDirs("go").dir, "models-probe.marker");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const write = (body: object): void => fs.writeFileSync(marker, JSON.stringify(body));

describe("holding the marker", () => {
  test("is exclusive, owner-only, and removed by its release", () => {
    const held = holdProbeMarker("go");
    expect(held).not.toBeNull();
    expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    expect(holdProbeMarker("go")).toBeNull();
    held!.release();
    expect(fs.existsSync(marker)).toBe(false);
    expect(holdProbeMarker("go")).not.toBeNull();
  });

  test("a stale marker is taken over, whether its age or its pid made it stale", () => {
    write({ pid: process.pid, at: Date.now() - PROBE_MARKER_STALE_MS - 1 });
    expect(holdProbeMarker("go")).not.toBeNull();
    fs.rmSync(marker);
    write({ pid: 999_999_999, at: Date.now() });
    expect(holdProbeMarker("go", { alive: () => false })).not.toBeNull();
  });

  test("a live fresh marker, or one still being written, is not taken", () => {
    write({ pid: process.pid, at: Date.now() });
    expect(holdProbeMarker("go")).toBeNull();
    fs.writeFileSync(marker, ""); // created, not yet filled: judged by its file time
    expect(holdProbeMarker("go")).toBeNull();
  });

  test("a release leaves a marker that is no longer its own", () => {
    const held = holdProbeMarker("go")!;
    write({ pid: process.pid, at: 1 });
    held.release();
    expect(fs.existsSync(marker)).toBe(true);
  });

  test("a refresh moves the marker's time to now, and a release removes the refreshed marker", () => {
    const clock = { t: 1_000_000 };
    const held = holdProbeMarker("go", { now: () => clock.t })!;
    clock.t += PROBE_MARKER_STALE_MS - 1000;
    held.refresh();
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({ pid: process.pid, at: clock.t });
    held.release();
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("a marker refreshed just before the run is not stale while the run is in progress", () => {
    const clock = { t: 1_000_000 };
    const d = { now: () => clock.t };
    const slowSteps = PROBE_MARKER_STALE_MS - 1000; // the recheck and the imports took almost the whole limit
    const runMs = PROBE_TIMEOUT_MS + 5_000; // the run, its kill and its cleanup

    const refreshed = holdProbeMarker("go", d)!;
    clock.t += slowSteps;
    refreshed.refresh();
    clock.t += runMs;
    expect(holdProbeMarker("go", d)).toBeNull(); // still held: nothing takes it over
    expect(fs.existsSync(marker)).toBe(true);
    refreshed.release();

    // The same timeline without the refresh: the marker aged out in the middle of the run.
    holdProbeMarker("go", d)!;
    clock.t += slowSteps + runMs;
    expect(holdProbeMarker("go", d)).not.toBeNull();
  });

  test("a refresh leaves a marker that is no longer its own", () => {
    const held = holdProbeMarker("go")!;
    write({ pid: process.pid, at: 1 });
    held.refresh();
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({ pid: process.pid, at: 1 });
  });

  test("a profile dir that is gone takes no marker and is not made", () => {
    expect(holdProbeMarker("missing")).toBeNull();
    expect(fs.existsSync(opencodeProfileDirs("missing").dir)).toBe(false);
  });

  test("the stale age covers the recheck and the probe's own timeout, with a margin", () => {
    expect(PROBE_MARKER_STALE_MS).toBeGreaterThan(PROBE_LIVENESS_BUDGET_MS + PROBE_TIMEOUT_MS);
  });
});

describe("waiting for the marker", () => {
  test("with none, returns at once without sleeping", async () => {
    let slept = 0;
    await waitForProbeMarker("go", { sleep: async () => { slept++; } });
    expect(slept).toBe(0);
  });

  test("a held marker is waited on until it is removed", async () => {
    write({ pid: process.pid, at: Date.now() });
    let slept = 0;
    await waitForProbeMarker("go", {
      sleep: async () => { if (++slept === 3) fs.rmSync(marker); },
    });
    expect(slept).toBe(3);
  });

  test("a stale marker, by age or by a dead pid, is removed and not waited on", async () => {
    let slept = 0;
    const sleep = async () => { slept++; };
    write({ pid: process.pid, at: Date.now() - PROBE_MARKER_STALE_MS - 1 });
    await waitForProbeMarker("go", { sleep });
    expect(fs.existsSync(marker)).toBe(false);
    write({ pid: 999_999_999, at: Date.now() });
    await waitForProbeMarker("go", { sleep, alive: () => false });
    expect(fs.existsSync(marker)).toBe(false);
    expect(slept).toBe(0);
  });

  test("a marker that never clears is waited on for the bound and no longer", async () => {
    const clock = { t: Date.now() };
    write({ pid: process.pid, at: clock.t });
    let slept = 0;
    await waitForProbeMarker("go", { now: () => clock.t, maxWaitMs: 1000, sleep: async (ms) => { slept++; clock.t += ms; } });
    expect(slept).toBe(10);
    expect(fs.existsSync(marker)).toBe(true);
  });
});

describe("the launch note", () => {
  test("is recent for the grace period and no longer", () => {
    expect(launchedRecently("go", 5000)).toBe(false);
    noteProfileLaunch("go", 5000);
    expect(launchedRecently("go", 5000 + LAUNCH_NOTE_GRACE_MS - 1)).toBe(true);
    expect(launchedRecently("go", 5000 + LAUNCH_NOTE_GRACE_MS)).toBe(false);
  });

  test("a note that cannot be written is not an error", () => {
    expect(() => noteProfileLaunch("missing")).not.toThrow();
    expect(launchedRecently("missing")).toBe(false);
  });
});
