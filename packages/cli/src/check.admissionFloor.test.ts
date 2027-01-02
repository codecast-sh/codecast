/**
 * The admission floor (ct-112182): a machine that cannot hold a project's
 * typecheck even with every other watcher stopped starts none, waits in the
 * queue for memory, then refuses with an exit a flow reads as the machine's.
 * Numbers from codecast-browser, the 8 GB host the kernel's OOM killer took
 * 13 watchers from on 2026-12-14 and 15. Linux only: a Mac admits as before.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { machineMemoryProbe, recordPeak, type MachineMemory, type Peak } from "./watcherMemory.js";
import { CheckFailure, summarize } from "./checkOutcome.js";
import { evalCondition } from "./workflow/condition.js";
import { QUEUE_HOLDER_ENV } from "./checkPlaces.js";
import { liveWords, shortHere } from "./checkCapacity.js";
import { capacityFor, checkProject, COLD_BUILDS_ENV, listQueue, listWatchers, makeRoom, readWatchState, watchDir, watcherIdentity, writeWatchState, type WatchState } from "./check.js";

const GB = 2 ** 30;
const MB = 2 ** 20;
let isolation: IsolatedCodecastDir;
const realIdentity = watcherIdentity.matches;
const realMemory = machineMemoryProbe.read;
const realPlatform = machineMemoryProbe.platform;
const realTotal = machineMemoryProbe.totalBytes;
const realColdBuilds = process.env[COLD_BUILDS_ENV];
beforeEach(() => {
  process.env[COLD_BUILDS_ENV] = "16";
  isolation = isolateCodecastDir("cast-check-floor-");
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
  machineMemoryProbe.read = () => null;
  machineMemoryProbe.platform = "linux";
  // A 16 GB machine, so the 2 GB margin holds on any host: above 40 GB it is a twentieth of the machine.
  machineMemoryProbe.totalBytes = () => 16 * GB;
});
afterEach(() => {
  isolation.restore();
  watcherIdentity.matches = realIdentity;
  machineMemoryProbe.read = realMemory;
  machineMemoryProbe.platform = realPlatform;
  machineMemoryProbe.totalBytes = realTotal;
  if (realColdBuilds === undefined) delete process.env[COLD_BUILDS_ENV];
  else process.env[COLD_BUILDS_ENV] = realColdBuilds;
});

const warm = (gb: number): Peak[] => [1, 2, 3].map((at) => ({ at, bytes: gb * GB, outcome: "clean" as const }));

describe("codecast-browser: 7.6 GB, its whole budget held in reserve", () => {
  const sizes = new Map<string, number>();
  afterEach(() => sizes.clear());
  // The cli watcher pid 2429 was at 2.1 GB on its first pass, 11 minutes after the reboot.
  const seedCli = () => {
    const root = "/wt/ct-111614";
    writeWatchState(watchDir(root, "cli"), { pid: process.pid, project: "cli", tsconfig: "x", root, startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0, askedAt: 1, peakRssBytes: 2.1 * GB });
    sizes.set(watchDir(root, "cli"), 2.1 * GB);
  };
  const host = (memory: MachineMemory, needPeaks: Peak[] = warm(3), platform: NodeJS.Platform = "linux") => capacityFor({
    totalBytes: 7.63 * GB, maxWatchers: 16, env: {}, platform,
    needPeaks: () => needPeaks, peaksOf: () => warm(3), learnedP95s: [3 * GB],
    measure: (w) => sizes.get(w.dir) ?? 0, watchers: listWatchers, memory: () => memory,
  });
  const after = { availableBytes: 974 * MB, swapUsedBytes: 1945 * MB, swapTotalBytes: 2047 * MB };

  test("the budget is 0 there, as the evictions logged all day", () => {
    const cap = host(after);
    expect(cap.capBytes).toBe(0);
    expect(cap.budgetBytes).toBe(0);
    expect(cap.pressure).toBe(true);
  });

  test("under pressure with 1 GB available, a 3 GB program starts nowhere and stops nothing", () => {
    seedCli();
    const cap = host(after);
    // 0.95 GB available less the 2 GB margin, plus the 2.1 GB the live watcher holds: 1.1 GB, under its 3 GB.
    expect(cap.floor!.roomBytes! / GB).toBeCloseTo(1.05, 1);
    expect(cap.floor!.needBytes).toBe(3 * GB);
    expect(makeRoom(cap, () => { throw new Error("nothing may be stopped for a program that cannot fit"); })).toBeNull();
    expect(readWatchState(watchDir("/wt/ct-111614", "cli"))).not.toBeNull();
  });

  test("on an empty machine at 0 GB the alone pass no longer applies", () => {
    expect(makeRoom(host({ availableBytes: 0, swapUsedBytes: 2 * GB, swapTotalBytes: 2 * GB }), () => {})).toBeNull();
  });

  test("a Mac with the same reading admits as before: its figure leaves out what the compressor frees, and it does not kill", () => {
    const low = { availableBytes: 0, swapUsedBytes: 2 * GB, swapTotalBytes: 2 * GB, pressureLevel: 2 };
    const mac = host(low, warm(3), "darwin");
    expect(mac.floor).toBeUndefined();
    expect(makeRoom(mac, () => {})).toEqual([]);
    seedCli();
    expect(makeRoom(host(low, warm(3), "darwin"), () => {})?.map((w) => w.project)).toEqual(["cli"]);
  });

  test("with the memory to hold it, the program starts alone as before, stopping the watcher in its way", () => {
    seedCli();
    const calm = host({ availableBytes: 4 * GB, swapUsedBytes: 0, swapTotalBytes: 2 * GB });
    expect(makeRoom(calm, () => {})?.map((w) => w.project)).toEqual(["cli"]);
    expect(makeRoom(host({ availableBytes: 6 * GB, swapUsedBytes: 0, swapTotalBytes: 2 * GB }), () => {})).toEqual([]);
  });

  test("a project killed by memory needs at least what it reached, not the 512 MB cold estimate a 0 budget gave it", () => {
    const killed: Peak[] = [...warm(2), { at: 4, bytes: 3.07 * GB, outcome: "oom" }];
    const cap = host({ availableBytes: 4.5 * GB, swapUsedBytes: 0, swapTotalBytes: 2 * GB }, killed);
    expect(cap.coldBytes).toBe(512 * MB);
    expect(cap.floor).toMatchObject({ needBytes: 3.07 * GB, basis: "killed" });
    // 4.5 GB available less the margin: 2.5 GB, under the 3.07 GB it died at.
    expect(makeRoom(cap, () => {})).toBeNull();
    expect(makeRoom(host({ availableBytes: 5.5 * GB, swapUsedBytes: 0, swapTotalBytes: 2 * GB }, killed), () => {})).toEqual([]);
  });
});

describe("an ask on a machine short of memory (this machine's own capacity, memory stubbed)", () => {
  const root = "/tree";
  const margin = 2 * GB;
  const startInto = (starts: string[]) => (r: string, p: { name: string; tsconfig: string }) => {
    starts.push(p.name);
    writeWatchState(watchDir(r, p.name), { pid: process.pid, project: p.name, tsconfig: p.tsconfig, root: r, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0 } as WatchState);
  };

  test("a watcher the kernel killed is not started again until memory would hold what it reached", async () => {
    for (const p of [...warm(2), { at: 4, bytes: 5 * GB, outcome: "oom" as const }]) recordPeak(root, "cli", { ...p, root });
    // 4.5 GB beyond the margin: more than the 4 GB cold estimate, less than the 5 GB it died at.
    machineMemoryProbe.read = () => ({ availableBytes: margin + 4.5 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
    const starts: string[] = [];
    const notes: string[] = [];
    const asked = Date.now();
    const err = await checkProject({ name: "cli", tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 1_500, kill: () => { throw new Error("nothing to stop"); }, start: startInto(starts), note: (l) => notes.push(l) }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckFailure);
    expect((err as CheckFailure).kind).toBe("no-room");
    expect((err as CheckFailure).message).toMatch(/^this machine could not check cli: after \d+s in the queue, with every watcher stopped this machine could give a new one 4\.5 GB \(.* available, 0\.0 GB held by watchers, 2\.0 GB kept free\) and the cli typecheck needs 5\.0 GB \(what it reached when memory last killed it\)$/);
    expect(Date.now() - asked).toBeLessThan(10_000);
    expect(notes.filter((l) => l.startsWith("queued for memory: "))).toHaveLength(1);
    expect(starts).toEqual([]);
    expect(listQueue()).toEqual([]);

    // Memory frees: the same ask starts it.
    machineMemoryProbe.read = () => ({ availableBytes: margin + 6 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
    const r = await checkProject({ name: "cli", tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 1_500, start: startInto(starts), note: () => {} });
    expect(starts).toEqual(["cli"]);
    expect(r.started).toBe(true);
  });

  test("a holder keeps no place after a no-room answer", async () => {
    const saved = process.env[QUEUE_HOLDER_ENV];
    process.env[QUEUE_HOLDER_ENV] = String(process.pid);
    try {
      for (const p of warm(5)) recordPeak(root, "cli", { ...p, root });
      machineMemoryProbe.read = () => ({ availableBytes: margin + 1 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
      const error = await checkProject({ name: "cli", tsconfig: "x" }, root, {
        budgetMs: 60_000, queueWaitMs: 500, start: () => { throw new Error("must not start"); }, note: () => {},
      }).catch((e) => e);
      expect(error.kind).toBe("no-room");
      expect(listQueue()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env[QUEUE_HOLDER_ENV];
      else process.env[QUEUE_HOLDER_ENV] = saved;
    }
  });

  test("memory that frees while the ask waits starts it without a refusal", async () => {
    let available = margin + 0.25 * GB;
    machineMemoryProbe.read = () => ({ availableBytes: available, swapUsedBytes: 0, swapTotalBytes: 0 });
    setTimeout(() => { available = margin + 8 * GB; }, 1_200);
    const starts: string[] = [];
    const notes: string[] = [];
    const r = await checkProject({ name: "web", tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 20_000, start: startInto(starts), note: (l) => notes.push(l) });
    expect(r.started).toBe(true);
    expect(notes[0]).toMatch(/^queued for memory: .* the web typecheck needs 4\.0 GB \(the estimate for a program not measured here yet\); starting when memory frees, or after 20s exiting 2/);
  });

  test("shortHere: what a project needs against what could be freed, unless its watcher is up or it fits", () => {
    machineMemoryProbe.read = () => ({ availableBytes: margin + 4.7 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
    for (const p of warm(5)) recordPeak(root, "cli", { ...p, root });
    for (const p of warm(3)) recordPeak(root, "web", { ...p, root });
    const cli = { name: "cli", tsconfig: "x" };
    expect(shortHere(root, cli)).toEqual({ needBytes: 5 * GB, roomBytes: 4.7 * GB, wholeBytes: 14 * GB });
    expect(shortHere(root, { name: "web", tsconfig: "x" })).toBeNull();
    writeWatchState(watchDir(root, "cli"), { pid: process.pid, project: "cli", tsconfig: "x", root, startedAt: 1, inProgress: true });
    expect(shortHere(root, cli)).toBeNull();
    machineMemoryProbe.platform = "darwin";
    fs.rmSync(watchDir(root, "cli"), { recursive: true, force: true });
    expect(shortHere(root, cli)).toBeNull();
  });

  test("a project above the whole machine is refused at once, with the size of machine it needs", async () => {
    for (const p of warm(40)) recordPeak(root, "huge", { ...p, root });
    machineMemoryProbe.read = () => ({ availableBytes: 100 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
    const starts: string[] = [];
    const asked = Date.now();
    const err = await checkProject({ name: "huge", tsconfig: "x" }, root, { budgetMs: 60_000, start: startInto(starts), note: () => {} }).catch((e) => e);
    expect(Date.now() - asked).toBeLessThan(2_000);
    expect((err as CheckFailure).kind).toBe("no-room");
    expect((err as CheckFailure).message).toMatch(/^this machine can never hold the huge typecheck: its [\d.]+ GB of memory leaves at most [\d.]+ GB for one watcher once 2\.0 GB is kept free, and huge needs 40\.0 GB \(its learned p95\)\. Check it on a machine with at least 42\.1 GB of memory$/);
    expect(starts).toEqual([]);
    expect(fs.existsSync(path.join(watchDir(root, "huge"), "queued_at"))).toBe(false);
    expect(summarize([{ project: "huge", failure: err }]).hint).toMatch(/^this machine can never check huge, so the change has no verdict here: check on a bigger machine/);
  });

  test("on a Mac the same asks start as before: a busy 32 GB Mac with no watchers reads 4 to 6 GB and runs 6 GB programs", async () => {
    machineMemoryProbe.platform = "darwin";
    machineMemoryProbe.read = () => ({ availableBytes: 0.5 * GB, swapUsedBytes: 6 * GB, swapTotalBytes: 8 * GB, pressureLevel: 2 });
    for (const p of [...warm(2), { at: 4, bytes: 5 * GB, outcome: "oom" as const }]) recordPeak(root, "cli", { ...p, root });
    for (const p of warm(40)) recordPeak(root, "huge", { ...p, root });
    const starts: string[] = [];
    const notes: string[] = [];
    for (const name of ["cli", "huge"]) {
      await checkProject({ name, tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 1_500, start: startInto(starts), note: (l) => notes.push(l) });
      // Each ask on an empty machine, as the Linux cases are.
      fs.rmSync(watchDir(root, name), { recursive: true, force: true });
    }
    expect(starts).toEqual(["cli", "huge"]);
    expect(notes.some((l) => /memory/.test(l))).toBe(false);
  });

  test("with room, an ask starts at once and says nothing about memory", async () => {
    machineMemoryProbe.read = () => ({ availableBytes: margin + 8 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
    const starts: string[] = [];
    const notes: string[] = [];
    await checkProject({ name: "web", tsconfig: "x" }, root, { budgetMs: 60_000, start: startInto(starts), note: (l) => notes.push(l) });
    expect(starts).toEqual(["web"]);
    expect(notes.some((l) => /memory/.test(l))).toBe(false);
  });
});

describe("the refusal is the machine's, never the change's", () => {
  const noRoom = { project: "cli", failure: new CheckFailure("this machine could not check cli", "no-room") };
  // The Check segment's own edges, read from the shipped template.
  const checkCast = fs.readFileSync(path.join(import.meta.dir, "workflow/templates/check.cast"), "utf-8");
  const edge = (to: string) => new RegExp(`verify -> ${to} \\[condition="([^"]+)"\\]`).exec(checkCast)![1]!;
  const route = (exit: number) => ["unjudged", "failed"].filter((to) => evalCondition(edge(to), { outcome: "failure", "verify.exit_code": String(exit), "line.commands.check": "cast ws check" }));

  test("it exits 2, which the Check segment stops as \"Not checked here\"", () => {
    const { exit, hint } = summarize([noRoom]);
    expect(exit).toBe(2);
    expect(hint).toMatch(/^this machine could not check cli, so the change has no verdict here/);
    expect(route(exit)).toEqual(["unjudged"]);
    // The other no-verdict exits still read as they did.
    expect(route(summarize([{ project: "cli", failure: new CheckFailure("x", "died") }]).exit)).toEqual(["failed"]);
  });

  test("it decides the exit over other failures with no verdict", () => {
    expect(summarize([noRoom, { project: "web", failure: new CheckFailure("x", "died") }]).exit).toBe(2);
    expect(summarize([noRoom, { project: "web", failure: new CheckFailure("x", "busy") }]).exit).toBe(2);
  });

  test("a typecheck's own result is unchanged: real errors elsewhere still exit 1, a clean one still 0", () => {
    expect(summarize([noRoom, { project: "web", errors: 3 }]).exit).toBe(1);
    expect(summarize([{ project: "web", errors: 0 }]).exit).toBe(0);
    expect(summarize([{ project: "web", errors: 2 }]).exit).toBe(1);
  });
});

test("a full queue says who holds the watchers: passes someone asked for, idle ones, and those idle past the recent-ask time", () => {
  const now = 100 * 60_000;
  const at = (min: number) => now - min * 60_000;
  const words = liveWords([
    { root: "/a", startedAt: at(90), askedAt: at(0), inProgress: true },
    { root: "/a", startedAt: at(90), askedAt: at(5), inProgress: false },
    { root: "/b", startedAt: at(90), askedAt: at(40), inProgress: false },
    // Never asked since it started: its start is the last sign anyone wanted it.
    { root: "/b", startedAt: at(20), inProgress: false },
    // Still building, though its asker left: the machine is busy, not idle.
    { root: "/b", startedAt: at(90), askedAt: at(8), inProgress: true },
  ], now);
  expect(words).toBe("5 live watchers in 2 trees: 1 mid-pass for an ask, 1 mid-pass with nobody waiting, 3 idle (2 not asked in 15 min)");
});
