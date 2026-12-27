/**
 * The shared typecheck's capacity: how many watchers a machine runs at once,
 * who is admitted by memory, and who makes room. Split out of check.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { machineMemoryProbe, parseVmStat, type MachineMemory, type Peak } from "./watcherMemory.js";
import { CheckFailure, summarize } from "./checkOutcome.js";
import { EXIT_BUSY } from "./infraExit.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { BIG_BUILD_BYTES, capacityFor, checkProject, coldBuildCap, coldBuildsFit, COLD_BUILDS_ENV, eventsPath, lastLogLine, listQueue, listWatchers, machineCapacity, HEAD_PATIENCE_MS, makeRoom, queueDir, RANKS_STALE_MS, ranksPath, readRanks, readWatchState, RECENT_ASK_MS, STAY_FIRST_ENV, statePath, waitingJobs, writeRanks, watchDir, watcherIdentity, watchReducer, writeWatchState, type WatchState } from "./check.js";

let isolation: IsolatedCodecastDir;
const realIdentity = watcherIdentity.matches;
const realMemory = machineMemoryProbe.read;
const realColdBuilds = process.env[COLD_BUILDS_ENV];
beforeEach(() => {
  // The cold-build cap follows this machine's cores; these tests pin it, and the cases about it set their own.
  process.env[COLD_BUILDS_ENV] = "16";
  isolation = isolateCodecastDir("cast-check-test-");
  // These tests stand in for a watcher with their own pid.
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
  // This machine's free memory changes under the tests: they admit by the cap unless a case gives the machine's numbers.
  machineMemoryProbe.read = () => null;
});
afterEach(() => {
  isolation.restore();
  watcherIdentity.matches = realIdentity;
  machineMemoryProbe.read = realMemory;
  if (realColdBuilds === undefined) delete process.env[COLD_BUILDS_ENV];
  else process.env[COLD_BUILDS_ENV] = realColdBuilds;
});

describe("the machine wide watcher cap", () => {
  test("preserves running passes even when they were requested longest ago", () => {
    const state: WatchState = { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: 1 };
    writeWatchState(watchDir("/tree", "busy"), state);
    writeWatchState(watchDir("/tree", "idle"), { ...state, project: "idle", inProgress: false, askedAt: 2 });
    expect(makeRoom(2, () => {})?.map((w) => w.project)).toEqual(["idle"]);
    expect(readWatchState(watchDir("/tree", "busy"))).not.toBeNull();
  });

  test("a run's own programs are stopped last, so `cast check` never rebuilds what it just checked", () => {
    const state: WatchState = { pid: process.pid, project: "mine", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: false, askedAt: 1 };
    writeWatchState(watchDir("/tree", "mine"), state);
    writeWatchState(watchDir("/other", "theirs"), { ...state, project: "theirs", root: "/other", askedAt: 2 });
    const protect = new Set([watchDir("/tree", "mine")]);
    expect(makeRoom(2, () => {}, Date.now(), protect)?.map((w) => w.project)).toEqual(["theirs"]);
    // Only protected programs left: the oldest still gives way rather than deadlocking the run.
    expect(makeRoom(1, () => {}, Date.now(), protect)?.map((w) => w.project)).toEqual(["mine"]);
    expect(fs.readFileSync(eventsPath(), "utf-8")).toMatch(/ evict theirs \/other .*cap 2 \[asked_s=\d+ frees_bytes=0\]\n.* evict mine \/tree /);
  });

  test("an ask waits in the queue while every slot holds a wanted pass, and gives up at its budget without killing any", async () => {
    const state: WatchState = { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: Date.now() };
    writeWatchState(watchDir("/tree", "busy"), state);
    const killed: number[] = [];
    const notes: string[] = [];
    let starts = 0;
    await expect(checkProject({ name: "next", tsconfig: "x" }, "/tree", {
      maxWatchers: 1, budgetMs: 1, kill: (pid) => killed.push(pid), start: () => { starts++; }, note: (l) => notes.push(l),
    })).rejects.toThrow("still queued");
    expect(notes.some((l) => l.startsWith("queued for the 1 typecheck slot:"))).toBe(true);
    expect(killed).toEqual([]);
    expect(starts).toBe(0);
    expect(readWatchState(watchDir("/tree", "busy"))).not.toBeNull();
    expect(listQueue()).toEqual([]);
  });

  test("a queued ask waits past the slot's finished pass while its watcher was asked recently, and starts once that ask is old", async () => {
    const busyDir = watchDir("/tree", "busy");
    const busy: WatchState = { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: Date.now() };
    writeWatchState(busyDir, busy);
    const killed: number[] = [];
    const start = (root: string, project: { name: string; tsconfig: string }) =>
      writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), errors: 0 });
    const notes: string[] = [];
    const ask = checkProject({ name: "next", tsconfig: "x" }, "/tree", { maxWatchers: 1, kill: (pid) => killed.push(pid), start, note: (l) => notes.push(l) });
    await pollUntil(() => notes.some((l) => l.startsWith("queued for the 1 typecheck slot:")), "the ask joining the queue");
    expect(killed).toEqual([]);
    // Its pass done, but asked a moment ago: whoever asked will ask again, so it keeps its slot. The queue asks makeRoom
    // the same question every second; asked directly, it answers without waiting on the queue's clock.
    writeWatchState(busyDir, { ...busy, inProgress: false, finishedAt: Date.now(), errors: 0 });
    expect(makeRoom(1, () => { throw new Error("a recently asked watcher was stopped"); })).toBeNull();
    expect(killed).toEqual([]);
    // As a watcher last asked long ago (writeWatchState keeps the newer ask of the same watcher, so a later one).
    writeWatchState(busyDir, { ...busy, startedAt: 2, inProgress: false, finishedAt: Date.now(), errors: 0, askedAt: Date.now() - RECENT_ASK_MS - 1 });
    const r = await ask;
    expect(r).toMatchObject({ project: "next", errors: 0, started: true });
    expect(killed).toEqual([process.pid]);
    expect(readWatchState(busyDir)).toBeNull();
  }, 20_000);

  test("a program that gave up and asked again keeps its place ahead of later asks", async () => {
    writeWatchState(watchDir("/tree", "busy"), { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: Date.now() });
    const opts = { maxWatchers: 1, budgetMs: 1, start: () => {} };
    await expect(checkProject({ name: "first", tsconfig: "x" }, "/tree", opts)).rejects.toThrow("still queued");
    const later = checkProject({ name: "later", tsconfig: "x" }, "/tree", { ...opts, budgetMs: 3_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const again = checkProject({ name: "first", tsconfig: "x" }, "/tree", { ...opts, budgetMs: 3_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    expect(listQueue().map((t) => t.project)).toEqual(["first", "later"]);
    await Promise.all([later, again]);
  });

  describe("served by the asking session's rank", () => {
    const ticket = (name: string, at: number, conversation?: string) =>
      fs.writeFileSync(`${queueDir()}/${name}.json`, JSON.stringify({ pid: process.pid, root: "/tree", project: name, at, ...(conversation ? { conversation } : {}) }));
    beforeEach(() => fs.mkdirSync(queueDir(), { recursive: true }));

    test("ranked asks first, lower rank first, then by arrival; with no rank file, oldest first", () => {
      ticket("old-unranked", 1, "convA");
      ticket("rank2", 2, "convB");
      ticket("rank1-late", 4, "convC");
      ticket("rank1-early", 3, "convD");
      ticket("no-session", 0);
      expect(listQueue().map((t) => t.project)).toEqual(["no-session", "old-unranked", "rank2", "rank1-early", "rank1-late"]);
      writeRanks({ convB: 2, convC: 1, convD: 1 });
      expect(listQueue().map((t) => t.project)).toEqual(["rank1-early", "rank1-late", "rank2", "no-session", "old-unranked"]);
      expect(waitingJobs()).toEqual([
        { kind: "typecheck", project: "rank1-early", conversationId: "convD", at: 3 },
        { kind: "typecheck", project: "rank1-late", conversationId: "convC", at: 4 },
        { kind: "typecheck", project: "rank2", conversationId: "convB", at: 2 },
        { kind: "typecheck", project: "no-session", at: 0 },
        { kind: "typecheck", project: "old-unranked", conversationId: "convA", at: 1 },
      ]);
      // No ranks from the server (the feature off, an older server): the file goes, and the order with it.
      writeRanks(undefined);
      expect(fs.existsSync(ranksPath())).toBe(false);
      expect(listQueue().map((t) => t.project)).toEqual(["no-session", "old-unranked", "rank2", "rank1-early", "rank1-late"]);
    });

    test("an unreadable or stale rank file falls back to oldest first", () => {
      ticket("first", 1, "convA");
      ticket("second", 2, "convB");
      fs.writeFileSync(ranksPath(), "{not json");
      expect(readRanks()).toBeNull();
      expect(listQueue().map((t) => t.project)).toEqual(["first", "second"]);
      writeRanks({ convB: 1 }, Date.now() - RANKS_STALE_MS - 1);
      expect(readRanks()).toBeNull();
      expect(listQueue().map((t) => t.project)).toEqual(["first", "second"]);
      writeRanks({ convB: 1 });
      expect(listQueue().map((t) => t.project)).toEqual(["second", "first"]);
    });

    test("the freed slot goes to the top-ranked waiter, not the one that asked first", async () => {
      const busyDir = watchDir("/tree", "busy");
      writeWatchState(busyDir, { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: Date.now() });
      const started: string[] = [];
      const start = (root: string, project: { name: string; tsconfig: string }) => {
        started.push(project.name);
        writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
      };
      const notes: string[] = [];
      const opts = { maxWatchers: 1, start, budgetMs: 20_000, queueWaitMs: 20_000 };
      writeRanks({ convHigh: 1, convLow: 3 });
      const unranked = checkProject({ name: "unranked", tsconfig: "x" }, "/tree", { ...opts, conversation: "convNone", note: (l) => notes.push(`unranked: ${l}`) }).catch((e) => e);
      await pollUntil(() => listQueue().length === 1, "the first ask joining the queue");
      const low = checkProject({ name: "low", tsconfig: "x" }, "/tree", { ...opts, conversation: "convLow" }).catch((e) => e);
      await pollUntil(() => listQueue().length === 2, "the second ask joining the queue");
      const high = checkProject({ name: "high", tsconfig: "x" }, "/tree", { ...opts, conversation: "convHigh" }).catch((e) => e);
      await pollUntil(() => listQueue().length === 3, "the third ask joining the queue");
      expect(listQueue().map((t) => t.project)).toEqual(["high", "low", "unranked"]);
      // The first to ask is told it has fallen behind the two ranked asks.
      await pollUntil(() => notes.some((l) => l.startsWith("unranked: queued: 2 asks ahead")), "the unranked ask told it is third");
      // The busy watcher's pass ends and it stops: one slot, and the asks race for it.
      fs.rmSync(busyDir, { recursive: true, force: true });
      await pollUntil(() => started.length === 1, "one ask taking the slot");
      // Long enough for any other ask to poll and (wrongly) take it too.
      await new Promise((r) => setTimeout(r, 2_500));
      expect(started).toEqual(["high"]);
      // Its watcher done and stopped, the next rank is served before the earlier unranked ask.
      fs.rmSync(watchDir("/tree", "high"), { recursive: true, force: true });
      await pollUntil(() => started.length === 2, "the next ask taking the slot");
      await new Promise((r) => setTimeout(r, 2_500));
      expect(started).toEqual(["high", "low"]);
      fs.rmSync(watchDir("/tree", "low"), { recursive: true, force: true });
      await pollUntil(() => started.length === 3, "the last ask taking the slot");
      expect(started).toEqual(["high", "low", "unranked"]);
      await Promise.all([unranked, low, high]);
    }, 60_000);

    test("a rank file that flips mid-wait never grants the slot twice", async () => {
      writeWatchState(watchDir("/tree", "busy"), { pid: process.pid, project: "busy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt: Date.now() });
      const started: string[] = [];
      const start = (root: string, project: { name: string; tsconfig: string }) => {
        started.push(project.name);
        writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
      };
      const opts = { maxWatchers: 1, start, budgetMs: 8_000, queueWaitMs: 8_000 };
      const a = checkProject({ name: "a", tsconfig: "x" }, "/tree", { ...opts, conversation: "convA" }).catch((e) => e);
      const b = checkProject({ name: "b", tsconfig: "x" }, "/tree", { ...opts, conversation: "convB" }).catch((e) => e);
      await pollUntil(() => listQueue().length === 2, "both asks joining the queue");
      // Each read may see a different first in line.
      let flip = false;
      const flipper = setInterval(() => { flip = !flip; writeRanks(flip ? { convA: 1, convB: 2 } : { convA: 2, convB: 1 }); }, 7);
      try {
        fs.rmSync(watchDir("/tree", "busy"), { recursive: true, force: true });
        await pollUntil(() => started.length === 1, "one ask taking the slot");
        await new Promise((r) => setTimeout(r, 3_000));
        expect(started).toHaveLength(1);
      } finally {
        clearInterval(flipper);
      }
      const results = await Promise.all([a, b]);
      expect(results.filter((r) => r instanceof Error && r.message.includes("still queued"))).toHaveLength(1);
    }, 30_000);
  });

  test("a running pass nobody waits on gives up its slot; one somebody waits on does not", () => {
    const now = Date.now();
    const seed = (project: string, askedAt: number) =>
      writeWatchState(watchDir("/tree", project), { pid: process.pid, project, tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true, askedAt });
    seed("wanted", now);
    expect(makeRoom(1, () => {}, now)).toBeNull();
    seed("abandoned", now - RECENT_ASK_MS - 1);
    expect(makeRoom(2, () => {}, now)?.map((w) => w.project)).toEqual(["abandoned"]);
    expect(readWatchState(watchDir("/tree", "wanted"))).not.toBeNull();
  });

  test("concurrent starts for different projects cannot exceed the cap", async () => {
    const starts: string[] = [];
    const start = (root: string, project: { name: string; tsconfig: string }) => {
      starts.push(project.name);
      setTimeout(() => writeWatchState(watchDir(root, project.name), {
        pid: process.pid, project: project.name, tsconfig: project.tsconfig, root,
        startedAt: Date.now(), inProgress: true,
      }), 100);
    };
    const results = await Promise.allSettled(["a", "b"].map((name) => checkProject({ name, tsconfig: "x" }, "/tree", { start, maxWatchers: 1, budgetMs: 1 })));
    expect(starts).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason.message.includes("still queued"))).toHaveLength(1);
  });

  test("the least recently asked watchers are stopped to make room, and their state files go with them", () => {
    const now = Date.now();
    const seed = (root: string, project: string, askedAt: number) =>
      writeWatchState(watchDir(root, project), { pid: process.pid, project, tsconfig: "x", root, startedAt: 1, inProgress: false, finishedAt: now, errors: 0, askedAt });
    seed("/t1", "a", now - RECENT_ASK_MS - 3_000);
    seed("/t1", "b", now - RECENT_ASK_MS - 1_000);
    seed("/t2", "a", now - RECENT_ASK_MS - 2_000);
    const killed: number[] = [];
    const evicted = makeRoom(2, (pid) => killed.push(pid));
    expect(evicted?.map((w) => `${w.root}/${w.project}`)).toEqual(["/t1/a", "/t2/a"]);
    expect(killed).toHaveLength(2);
    expect(readWatchState(watchDir("/t1", "a"))).toBeNull();
    expect(readWatchState(watchDir("/t1", "b"))).not.toBeNull();
    // A state file whose pid is dead is cleared on listing rather than counted.
    writeWatchState(watchDir("/t3", "z"), { pid: 999999999, project: "z", tsconfig: "x", root: "/t3", startedAt: 1, inProgress: true });
    expect(makeRoom(2, () => {})).toEqual([]);
    expect(readWatchState(watchDir("/t3", "z"))).toBeNull();
  });
});

describe("admission by memory", () => {
  const GB = 2 ** 30;
  const seed = (project: string, extra: Partial<WatchState> = {}) =>
    writeWatchState(watchDir("/tree", project), { pid: process.pid, project, tsconfig: "x", root: "/tree", startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0, askedAt: 1, ...extra });
  const sizes: Record<string, number> = { web: 6 * GB, cli: 2 * GB, convex: 3 * GB };
  const capacity = (needBytes: number, budget = 12 * GB) => ({ maxWatchers: 16, budgetBytes: budget, needBytes, holdOf: (w: WatchState) => sizes[w.project] ?? 0 });

  test("small watchers no longer count as whole slots: a new one starts beside them while memory fits", () => {
    seed("web");
    seed("cli");
    expect(makeRoom(capacity(3 * GB), () => {})).toEqual([]);
  });

  test("past the budget, the least recently asked are stopped until the need fits, and the event names the memory", () => {
    seed("web", { askedAt: 3 });
    seed("cli", { askedAt: 1 });
    seed("convex", { askedAt: 2 });
    // 3 GB short: convex alone frees that, so it goes instead of cli (asked longer ago) and convex both.
    const evicted = makeRoom(capacity(4 * GB), () => {});
    expect(evicted?.map((w) => w.project)).toEqual(["convex"]);
    expect(fs.readFileSync(eventsPath(), "utf-8")).toMatch(/evict convex \/tree .*11\.0 GB reserved of 12\.0 GB, need 4\.0 GB, frees 3\.0 GB \[asked_s=\d+ frees_bytes=3221225472\]/);
    // The victim's log ends saying so, so an asker still waiting on it retries instead of reporting a death.
    expect(lastLogLine(watchDir("/tree", "convex"))).toMatch(/^stopped to make room for another watcher \(cap 16, 11\.0 GB reserved/);
  });

  test("an ask behind the first gets no empty-machine pass: it must fit beside the first's need", () => {
    expect(makeRoom({ ...capacity(13 * GB), strict: true }, () => {}, Date.now(), new Set(), false)).toBeNull();
    expect(makeRoom({ ...capacity(12 * GB), strict: true }, () => {}, Date.now(), new Set(), false)).toEqual([]);
    expect(makeRoom(capacity(13 * GB), () => {}, Date.now(), new Set(), false)).toEqual([]);
  });

  test("an ask further back in line starts if it fits as things are, and never stops anything to fit", () => {
    seed("web", { askedAt: 3 });
    const killed: number[] = [];
    expect(makeRoom(capacity(5 * GB), (pid) => killed.push(pid), Date.now(), new Set(), false)).toEqual([]);
    expect(makeRoom(capacity(7 * GB), (pid) => killed.push(pid), Date.now(), new Set(), false)).toBeNull();
    expect(killed).toEqual([]);
  });

  test("a need that only fits by stopping a wanted pass waits, and stops nothing", () => {
    seed("web", { inProgress: true, askedAt: Date.now() });
    const killed: number[] = [];
    expect(makeRoom(capacity(7 * GB), (pid) => killed.push(pid))).toBeNull();
    expect(killed).toEqual([]);
  });

  test("a watcher written before memory admission (no repo, no peak) is read and held by what it measures", () => {
    const dir = watchDir("/tree", "legacy");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(statePath(dir), JSON.stringify({ pid: process.pid, project: "legacy", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0 }));
    const cap = machineCapacity("/tree", "next", 16);
    const [w] = listWatchers();
    expect(w!.repo).toBeUndefined();
    const held = cap.holdOf!(w!);
    expect(held).toBeGreaterThan(10 * 2 ** 20);
    expect(held).toBeLessThan(cap.ceilingBytes);
  });

  describe("through the machine's own measurements", () => {
    // A budget of 0.3 GB: this test process (the "watcher") measures more than that with any need beside it.
    let before: string | undefined;
    beforeEach(() => {
      before = process.env.CAST_CHECK_RESERVE_GB;
      process.env.CAST_CHECK_RESERVE_GB = String(os.totalmem() / GB - 0.3);
    });
    afterEach(() => {
      if (before === undefined) delete process.env.CAST_CHECK_RESERVE_GB;
      else process.env.CAST_CHECK_RESERVE_GB = before;
    });

    test("an ask queues for memory behind a wanted pass, and gives up as busy", async () => {
      seed("busy0", { inProgress: true, askedAt: Date.now(), peakRssBytes: GB });
      const notes: string[] = [];
      const err = await checkProject({ name: "next", tsconfig: "x" }, "/tree", { budgetMs: 1, start: () => { throw new Error("must not start"); }, note: (l) => notes.push(l) }).catch((e) => e);
      expect(err).toBeInstanceOf(CheckFailure);
      expect(err.kind).toBe("busy");
      expect(notes.some((l) => /^queued for typecheck memory \(needs 0\.\d GB of 0\.3 GB\): the live watchers hold passes someone is waiting on or were asked in the last 15 min \(busy/.test(l))).toBe(true);
    });

    test("a queued ask answers 75 within the queue's own wait, however long the caller would have waited", async () => {
      seed("busy0", { inProgress: true, askedAt: Date.now(), peakRssBytes: GB });
      const t = Date.now();
      const err = await checkProject({ name: "next", tsconfig: "x" }, "/tree", { budgetMs: 60_000, queueWaitMs: 1_500, start: () => { throw new Error("must not start"); } }).catch((e) => e);
      expect(err.kind).toBe("busy");
      expect(Date.now() - t).toBeLessThan(10_000);
      expect(summarize([{ project: "next", failure: err }]).exit).toBe(EXIT_BUSY);
    });

    test("an idle watcher is stopped to make room, by the peak it reached", async () => {
      seed("idle0", { peakRssBytes: GB, askedAt: 1 });
      const killed: number[] = [];
      const notes: string[] = [];
      const start = (root: string, project: { name: string; tsconfig: string }) =>
        writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), errors: 0 });
      const r = await checkProject({ name: "next", tsconfig: "x" }, "/tree", { kill: (pid) => killed.push(pid), start, note: (l) => notes.push(l) });
      expect(r).toMatchObject({ project: "next", started: true, firstPass: true });
      expect(killed).toEqual([process.pid]);
      expect(notes.some((l) => /^stopped the idle0 watcher for \/tree \(idle, asked \d+m ago\) to stay within the 0\.3 GB typecheck watchers share on this machine$/.test(l))).toBe(true);
    });
  });

  test("each finished pass hands its hooks the moment to record a peak, before the state is written", () => {
    const dir = watchDir("/tree", "cli");
    const state: WatchState = { pid: process.pid, project: "cli", tsconfig: "x", root: "/tree", startedAt: 1, inProgress: true };
    const events: string[] = [];
    const reduce = watchReducer(dir, state, { onStart: () => events.push("start"), onDone: () => { events.push("done"); state.peakRssBytes = 123; } });
    reduce("[9:41:02 AM] Starting compilation in watch mode...");
    reduce("Found 0 errors. Watching for file changes.");
    expect(events).toEqual(["start", "done"]);
    expect(readWatchState(dir)?.peakRssBytes).toBe(123);
  });
});

describe("the 128 GB machine the first version throttled (MacBook-Pro-182, 2026-11-14)", () => {
  const GB = 2 ** 30;
  // Learned there: web 5.4 GB, mobile 3.8, backend 6.4 (p95); cli unmeasured.
  const learned: Record<string, number> = { web: 5.4, mobile: 3.8, backend: 6.4 };
  const peaksFor = (project: string) => (learned[project] ? [1, 2, 3].map((at) => ({ at, bytes: learned[project]! * GB, outcome: "clean" as const })) : []);
  const projects = ["web", "mobile", "backend", "cli"];

  /** Start watchers one by one, every one a first pass someone is waiting on (none can be stopped), until admission says no. */
  function concurrent(opts: { env?: NodeJS.ProcessEnv; learnedP95s?: number[]; peaks?: (p: string) => ReturnType<typeof peaksFor>; use?: (p: string) => number }): number {
    const peaks = opts.peaks ?? peaksFor;
    const use = new Map<string, number>();
    let started = 0;
    for (let i = 0; i < 40; i++) {
      const project = projects[i % projects.length]!;
      const cap = capacityFor({
        totalBytes: 128 * GB, maxWatchers: 16, env: opts.env ?? {},
        needPeaks: () => peaks(project), peaksOf: (w) => peaks(w.project),
        learnedP95s: opts.learnedP95s ?? Object.values(learned).map((g) => g * GB),
        measure: (w) => use.get(w.dir) ?? 0,
      });
      if (makeRoom(cap, () => { throw new Error("nothing here may be stopped"); }) === null) break;
      const root = `/wt${i}`;
      writeWatchState(watchDir(root, project), { pid: process.pid, project, tsconfig: "x", root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
      use.set(watchDir(root, project), (opts.use ?? ((p) => (learned[p] ?? 2) * GB * 0.6))(project));
      started++;
    }
    return started;
  }

  test("with the learned sizes, all 16 slots fill: more than the 10 the count rule allowed", () => {
    expect(concurrent({})).toBe(16);
  });

  test("with nothing learned yet (the rollout moment that broke), still at least 10", () => {
    expect(concurrent({ learnedP95s: [], peaks: () => [] })).toBeGreaterThanOrEqual(10);
  });

  test("when memory says the machine is full, one watcher still runs, and no more", () => {
    expect(concurrent({ env: { CAST_CHECK_RESERVE_GB: "127" }, use: () => 8 * GB })).toBe(1);
  });

  test("a project given a larger heap is counted by it: what it reserves, and what its running watcher holds", () => {
    const big = [1, 2, 3].map((at) => ({ at, bytes: 11 * GB, outcome: "clean" as const }));
    const cap = (heapMb: number | undefined, peaks: Array<Peak>) => capacityFor({ totalBytes: 128 * GB, maxWatchers: 16, env: {}, heapMb, needPeaks: () => peaks, peaksOf: () => big, learnedP95s: [], measure: () => 0 });
    expect(cap(undefined, big).needBytes).toBe(10 * GB);
    expect(cap(12288, big).needBytes).toBe(13.75 * GB);
    expect(cap(12288, [{ at: 1, bytes: 11 * GB, outcome: "oom" }]).needBytes).toBe(15 * GB);
    // Another project's ask (no larger heap of its own) still counts a first pass that has one by what it reaches.
    const running = { pid: 1, project: "web", tsconfig: "x", root: "/wt", dir: "/d", startedAt: 1, inProgress: true };
    expect(cap(undefined, big).holdOf!(running)).toBe(10 * GB);
    expect(cap(undefined, big).holdOf!({ ...running, heapMb: 12288 })).toBe(11 * GB);
  });

  test("the numbers check-status showed then are now a machine with room", () => {
    const cap = capacityFor({ totalBytes: 128 * GB, maxWatchers: 16, env: {}, needPeaks: () => [], peaksOf: (w) => peaksFor(w.project), learnedP95s: Object.values(learned).map((g) => g * GB), measure: () => 0 });
    expect(cap.budgetBytes).toBe(Math.round(128 * GB * 0.8));
    expect(cap.capBytes).toBe(Math.round(128 * GB * 0.8));
    expect(cap.pressure).toBe(false);
    expect(cap.coldBytes).toBe(5.4 * GB);
    expect(cap.needBytes).toBe(5.4 * GB);
  });
});

describe("admission by what the machine can give now", () => {
  const GB = 2 ** 30;
  // `vm_stat` on the 128 GB laptop the fixed budget put 21 GB into swap (2026-11-21, load ~260).
  const laptopVmStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     7821.
Pages active:                                1481968.
Pages inactive:                              1479206.
Pages speculative:                               678.
Pages throttled:                                   0.
Pages wired down:                            1062436.
Pages purgeable:                                   8.
File-backed pages:                            966961.
Anonymous pages:                             1994891.`;
  const laptop: MachineMemory = { availableBytes: parseVmStat(laptopVmStat)!, swapUsedBytes: 21.0 * GB, swapTotalBytes: 21.5 * GB, pressureLevel: 2 };
  const warm = (gb: number): Peak[] => [1, 2, 3].map((at) => ({ at, bytes: gb * GB, outcome: "clean" as const }));
  const sizes = new Map<string, number>();
  const seed = (project: string, gb: number, extra: Partial<WatchState> = {}) => {
    const root = `/wt/${project}`;
    writeWatchState(watchDir(root, project), { pid: process.pid, project, tsconfig: "x", root, startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0, askedAt: 1, peakRssBytes: gb * GB, ...extra });
    sizes.set(watchDir(root, project), gb * GB);
  };
  const capacity = (memory: MachineMemory | null) => capacityFor({
    totalBytes: 128 * GB, maxWatchers: 16, env: {},
    needPeaks: () => warm(5.4), peaksOf: () => warm(5.4), learnedP95s: [5.4 * GB],
    measure: (w) => sizes.get(w.dir) ?? 0, watchers: listWatchers, memory: () => memory,
  });
  afterEach(() => sizes.clear());

  /** The laptop's 16 watchers: 10 idle, 4 stuck "checking" that nobody asked about for hours, 2 passes someone waits on. */
  const seedLaptop = () => {
    for (let i = 0; i < 10; i++) seed(`idle${i}`, 3, { askedAt: 100 + i });
    for (let i = 0; i < 4; i++) seed(`stuck${i}`, 5, { inProgress: true, askedAt: Date.now() - 2 * 60 * 60_000 });
    for (let i = 0; i < 2; i++) seed(`wanted${i}`, 6, { inProgress: true, askedAt: Date.now() });
  };

  test("on the laptop in swap, a new watcher only replaces the least recently asked: the machine never takes on more", () => {
    seedLaptop();
    const cap = capacity(laptop);
    // 62 GB held, 16 GB available: under the fixed rule that was room for 40 GB more (a 102.4 GB budget).
    expect(cap.pressure).toBe(true);
    expect(cap.budgetBytes).toBe(62 * GB);
    const evicted = makeRoom(cap, () => {})!;
    expect(evicted.map((w) => w.project)).toEqual(["idle0", "idle1", "idle2"]);
    const live = listWatchers();
    expect(live.map((w) => w.project)).toEqual(expect.arrayContaining(["wanted0", "wanted1"]));
    // Freed 9 GB for a 6.75 GB need: the fleet shrinks by what it gave up, and the event says why.
    expect(live.reduce((a, w) => a + sizes.get(w.dir)!, 0) + cap.needBytes!).toBeLessThanOrEqual(62 * GB);
    expect(fs.readFileSync(eventsPath(), "utf-8")).toMatch(/evict idle0 .*62\.0 GB reserved of 62\.0 GB under memory pressure, need 6\.8 GB/);
  });

  test("short of memory, eviction also pays back what available memory falls short of the bar", () => {
    seedLaptop();
    // Linux has no kernel verdict: swap more than half used with 4 GB available is pressure, 8.8 GB short of twice the 6.4 GB margin.
    const cap = capacity({ availableBytes: 4 * GB, swapUsedBytes: 6 * GB, swapTotalBytes: 8 * GB });
    expect(cap.pressure).toBe(true);
    const evicted = makeRoom(cap, () => {})!;
    // 6.75 GB need + 8.8 GB deficit: six idle watchers (18 GB), not the three the need alone takes.
    expect(evicted.map((w) => w.project)).toEqual(["idle0", "idle1", "idle2", "idle3", "idle4", "idle5"]);
  });

  test("when only wanted passes are left to stop, the ask waits rather than push the machine further", () => {
    for (let i = 0; i < 2; i++) seed(`wanted${i}`, 6, { inProgress: true, askedAt: Date.now() });
    expect(makeRoom(capacity(laptop), () => { throw new Error("nothing here may be stopped"); })).toBeNull();
  });

  test("an empty machine under pressure still runs the first watcher an ask needs, but nothing behind it", () => {
    const cap = capacity(laptop);
    expect(makeRoom(cap, () => {})).toEqual([]);
    expect(makeRoom({ ...cap, strict: true }, () => {}, Date.now(), new Set(), false)).toBeNull();
  });

  test("a calm machine admits beside live watchers what is available beyond the margin, and no more", () => {
    seed("web", 5, { askedAt: 1 });
    seed("cli", 2, { askedAt: 2 });
    // 7 GB held + 20 GB available - 6.4 GB margin: a 6.75 GB need fits beside them.
    expect(makeRoom(capacity({ availableBytes: 20 * GB, swapUsedBytes: 0, swapTotalBytes: 0, pressureLevel: 1 }), () => {})).toEqual([]);
    // 10 GB available leaves 3.6 GB: the less recently asked one goes.
    expect(makeRoom(capacity({ availableBytes: 10 * GB, swapUsedBytes: 0, swapTotalBytes: 0, pressureLevel: 1 }), () => {})?.map((w) => w.project)).toEqual(["web"]);
  });

  test("nearly full swap with plenty available is old swap, not pressure", () => {
    seed("web", 5);
    const cap = capacity({ availableBytes: 40 * GB, swapUsedBytes: 3 * GB, swapTotalBytes: 4 * GB });
    expect(cap.pressure).toBe(false);
    expect(makeRoom(cap, () => {})).toEqual([]);
  });
});

describe("cold builds: first passes run a few at a time", () => {
  const GB = 2 ** 30;

  test("the cap scales with cores, 1 to 3, unless set", () => {
    expect(coldBuildCap(4, {})).toBe(1);
    expect(coldBuildCap(12, {})).toBe(2);
    expect(coldBuildCap(18, {})).toBe(3);
    expect(coldBuildCap(64, {})).toBe(3);
    expect(coldBuildCap(18, { [COLD_BUILDS_ENV]: "5" })).toBe(5);
    expect(coldBuildCap(18, { [COLD_BUILDS_ENV]: "0" })).toBe(3);
  });

  test("a big project counts as two, and one always runs on a machine building nothing", () => {
    const big = BIG_BUILD_BYTES + GB;
    expect(coldBuildsFit([], big, 1)).toBe(true);
    expect(coldBuildsFit([null, 2 * GB], null, 3)).toBe(true);
    expect(coldBuildsFit([null, 2 * GB, null], null, 3)).toBe(false);
    // Two small fit in three; two big do not.
    expect(coldBuildsFit([null], null, 3)).toBe(true);
    expect(coldBuildsFit([big], big, 3)).toBe(false);
    expect(coldBuildsFit([big], null, 3)).toBe(true);
    expect(coldBuildsFit([big], null, 2)).toBe(false);
  });

  test("the boot burst: 16 asks at once start at most the cap, the rest as first passes finish, in order", async () => {
    process.env[COLD_BUILDS_ENV] = "3";
    const started: string[] = [];
    const start = (root: string, project: { name: string; tsconfig: string }) => {
      started.push(project.name);
      writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
    };
    const notes: string[] = [];
    const names = Array.from({ length: 16 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    const asks: Array<Promise<unknown>> = [];
    for (const name of names) {
      asks.push(checkProject({ name, tsconfig: "x" }, "/tree", { start, maxWatchers: 16, budgetMs: 400_000, queueWaitMs: 400_000, note: (l) => notes.push(`${name}: ${l}`) }));
      // Joining one after another fixes the order the queue keeps.
      await new Promise((r) => setTimeout(r, 5));
    }
    const cold = () => listWatchers().filter((w) => !w.firstFinishedAt);
    // Starts come seconds apart on a loaded machine: wait for the count expected, then a while longer to see no more.
    const startsReach = async (n: number) => {
      for (const until = Date.now() + 90_000; started.length < n && Date.now() < until; ) {
        await new Promise((r) => setTimeout(r, 250));
        expect(cold().length).toBeLessThanOrEqual(3);
      }
      await new Promise((r) => setTimeout(r, 2_000));
      expect(cold().length).toBeLessThanOrEqual(3);
      expect(started).toEqual(names.slice(0, n));
    };
    await startsReach(3);
    expect(notes).toContain("p03: queued: waiting for 3 cold builds to finish (3 first passes at a time on this machine); starting when one does (cast queue lists them)");
    // An ask for a watcher that already exists is never held by the cap: it waits on that watcher's pass, not the queue.
    const again = await checkProject({ name: "p00", tsconfig: "x" }, "/tree", { start, maxWatchers: 16, budgetMs: 1_000 }).catch((e) => e);
    expect(again).toBeInstanceOf(CheckFailure);
    expect(again.kind).toBe("wait-elapsed");
    expect(started).toHaveLength(3);
    // Finishing one first pass lets exactly one more start.
    const finish = (w: WatchState & { dir: string }) => writeWatchState(w.dir, { ...w, inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0 });
    finish(cold()[0]!);
    await startsReach(4);
    while (started.length < names.length) {
      const next = Math.min(names.length, started.length + cold().length);
      for (const w of cold()) finish(w);
      await startsReach(next);
    }
    for (const w of cold()) finish(w);
    await Promise.all(asks);
  }, 400_000);
});

// ct-119430: a check that had waited longest gave up after its 3 minutes, and the slot went to one further back before
// it had asked again.
describe("the ask first in line stays while a first pass runs", () => {
  let started: string[];
  const start = (root: string, project: { name: string; tsconfig: string }) => {
    started.push(project.name);
    writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0, askedAt: Date.now() });
  };
  const running = () => writeWatchState(watchDir("/tree", "running"), { pid: process.pid, project: "running", tsconfig: "x", root: "/tree", startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
  const finish = () => writeWatchState(watchDir("/tree", "running"), { ...readWatchState(watchDir("/tree", "running"))!, inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0 });
  const ask = (name: string, o: { stayFirstMs?: number; budgetMs?: number } = {}) => {
    const began = Date.now();
    return checkProject({ name, tsconfig: "x" }, "/tree", { start, maxWatchers: 16, budgetMs: 60_000, queueWaitMs: 1_500, ...o })
      .then(() => ({ kind: "answered", ms: Date.now() - began }), (e) => ({ kind: e.kind as string, ms: Date.now() - began }));
  };
  beforeEach(() => {
    process.env[COLD_BUILDS_ENV] = "1";
    started = [];
    running();
  });

  test("it outlasts the queue's wait and takes the slot, while one further back gives up on time", async () => {
    const first = ask("first", { stayFirstMs: 30_000 });
    await pollUntil(() => listQueue().length === 1, "the first ask joining the queue");
    const behind = await ask("behind", { stayFirstMs: 30_000 });
    expect(behind.kind).toBe("busy");
    expect(listQueue().map((t) => t.project)).toEqual(["first"]);
    finish();
    expect((await first).kind).toBe("answered");
    expect(started).toEqual(["first"]);
  }, 60_000);

  test("its longer stay ends too, and never outlasts the ask's own budget", async () => {
    const stayed = await ask("first", { stayFirstMs: 2_000 });
    expect(stayed.kind).toBe("busy");
    expect(stayed.ms).toBeGreaterThanOrEqual(3_500);
    const budgeted = await ask("first", { stayFirstMs: 300_000, budgetMs: 2_500 });
    expect(budgeted.kind).toBe("busy");
    expect(budgeted.ms).toBeLessThan(20_000);
    expect(listQueue()).toEqual([]);
  }, 60_000);

  test("an ask that does not say so gives up at the queue's wait, first or not", async () => {
    expect(process.env[STAY_FIRST_ENV]).toBeUndefined();
    const r = await ask("first");
    expect(r.kind).toBe("busy");
    expect(listQueue()).toEqual([]);
    process.env[STAY_FIRST_ENV] = "1";
    try {
      const stays = ask("first", { budgetMs: 30_000 });
      await new Promise((done) => setTimeout(done, 4_000));
      expect(listQueue()).toHaveLength(1);
      finish();
      expect((await stays).kind).toBe("answered");
    } finally {
      delete process.env[STAY_FIRST_ENV];
    }
  }, 60_000);

  test("a first in line that died gives way at once", async () => {
    fs.mkdirSync(queueDir(), { recursive: true });
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    fs.writeFileSync(`${queueDir()}/gone.json`, JSON.stringify({ pid: gone.pid, root: "/tree", project: "gone", at: 1 }));
    const next = ask("next", { stayFirstMs: 30_000 });
    await pollUntil(() => listQueue().map((t) => t.project).join() === "next", "the dead ask's place cleared");
    finish();
    expect((await next).kind).toBe("answered");
  }, 60_000);

  test("two asks for one check at the same moment start it once, and both get its answer", async () => {
    const both = Promise.all([ask("same", { stayFirstMs: 30_000 }), ask("same", { stayFirstMs: 30_000 })]);
    await pollUntil(() => listQueue().length === 2, "both asks joining the queue");
    finish();
    expect((await both).map((r) => r.kind)).toEqual(["answered", "answered"]);
    expect(started).toEqual(["same"]);
  }, 60_000);
});

describe("eviction without thrash (ct-100924)", () => {
  const GB = 2 ** 30;
  const MIN = 60_000;
  const seed = (project: string, extra: Partial<WatchState> = {}) => {
    const root = `/wt/${project}`;
    writeWatchState(watchDir(root, project), { pid: process.pid, project, tsconfig: "x", root, startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0, askedAt: Date.now() - 60 * MIN, ...extra });
  };

  test("a watcher asked 5 minutes ago is never stopped, whatever the cap or the memory says", () => {
    seed("fresh", { askedAt: Date.now() - 5 * MIN });
    const stop = () => { throw new Error("a recently asked watcher was stopped"); };
    expect(makeRoom(1, stop)).toBeNull();
    expect(makeRoom({ maxWatchers: 16, budgetBytes: 10 * GB, needBytes: 6 * GB, holdOf: () => 8 * GB }, stop)).toBeNull();
    expect(readWatchState(watchDir("/wt/fresh", "fresh"))).not.toBeNull();
    // Past the window it gives way like any idle watcher.
    // A later watcher (writeWatchState keeps the newer ask of the same watcher).
    seed("fresh", { startedAt: 2, askedAt: Date.now() - RECENT_ASK_MS - 1 });
    expect(makeRoom(1, () => {})?.map((w) => w.project)).toEqual(["fresh"]);
  });

  test("an ask that would need it waits in the queue and stops nothing", async () => {
    seed("fresh", { askedAt: Date.now() - 5 * MIN });
    const killed: number[] = [];
    let starts = 0;
    const err = await checkProject({ name: "next", tsconfig: "x" }, "/tree", { maxWatchers: 1, budgetMs: 60_000, queueWaitMs: 1_500, kill: (pid) => killed.push(pid), start: () => { starts++; } }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckFailure);
    expect(err.kind).toBe("busy");
    expect(err.message).toMatch(/asked in the last 15 min/);
    expect(killed).toEqual([]);
    expect(starts).toBe(0);
  });

  test("one large idle watcher goes instead of five small ones when it alone frees enough", () => {
    for (let i = 0; i < 5; i++) seed(`small${i}`, { askedAt: Date.now() - (90 - i) * MIN });
    seed("large", { askedAt: Date.now() - 30 * MIN });
    const hold = (w: WatchState) => (w.project === "large" ? 8 * GB : 1.5 * GB);
    // 15.5 GB held of 16 GB: a 7 GB need is 6.5 GB short. Oldest first would stop all five small ones (7.5 GB).
    const evicted = makeRoom({ maxWatchers: 16, budgetBytes: 16 * GB, needBytes: 7 * GB, holdOf: hold }, () => {});
    expect(evicted?.map((w) => w.project)).toEqual(["large"]);
    expect(listWatchers()).toHaveLength(5);
  });

  test("with nothing alone enough, the largest goes first, and it stops as soon as the need fits", () => {
    seed("a", { askedAt: Date.now() - 90 * MIN });
    seed("b", { askedAt: Date.now() - 80 * MIN });
    seed("c", { askedAt: Date.now() - 70 * MIN });
    seed("d", { askedAt: Date.now() - 60 * MIN });
    const gb: Record<string, number> = { a: 1, b: 4, c: 3, d: 2 };
    // 10 GB held of 10 GB, need 6: b (4) first, then the oldest that closes the last 2 GB alone (a frees 1, so c).
    const evicted = makeRoom({ maxWatchers: 16, budgetBytes: 10 * GB, needBytes: 6 * GB, holdOf: (w) => gb[w.project]! * GB }, () => {});
    expect(evicted?.map((w) => w.project)).toEqual(["b", "c"]);
  });

  test("an idle watcher holds its peak, not its compressed RSS, and the budget, the fit and what stopping it frees agree", () => {
    seed("web", { askedAt: Date.now() - 60 * MIN, peakRssBytes: 6 * GB });
    seed("cli", { askedAt: Date.now() - 50 * MIN, peakRssBytes: 2 * GB });
    const warm = (gb: number): Peak[] => [1, 2, 3].map((at) => ({ at, bytes: gb * GB, outcome: "clean" as const }));
    const cap = capacityFor({
      totalBytes: 128 * GB, maxWatchers: 16, env: {},
      needPeaks: () => warm(6), peaksOf: () => warm(4), learnedP95s: [4 * GB],
      // What ps says of idle watchers macOS has compressed.
      measure: () => 0.1 * GB,
      watchers: listWatchers, memory: () => ({ availableBytes: 10 * GB, swapUsedBytes: 0, swapTotalBytes: 0, pressureLevel: 1 }),
    });
    const held = (p: string) => cap.holdOf!(listWatchers().find((w) => w.project === p)!);
    expect(held("web")).toBe(6 * GB);
    expect(held("cli")).toBe(2 * GB);
    // The budget counts the watchers by those same holds: 8 GB, plus 10 GB available less the 6.4 GB margin.
    const margin = Math.round(128 * GB * 0.05);
    expect(cap.budgetBytes).toBe(8 * GB + 10 * GB - margin);
    // A 7.5 GB need is 3.9 GB short; web alone frees 6 GB, so it alone goes. By RSS every watcher freed 0.1 GB and both went.
    expect(cap.needBytes).toBe(7.5 * GB);
    expect(makeRoom(cap, () => {})!.map((w) => w.project)).toEqual(["web"]);
    expect(fs.readFileSync(eventsPath(), "utf-8")).toMatch(new RegExp(`evict web .*frees 6\\.0 GB \\[asked_s=\\d+ frees_bytes=${6 * GB}\\]`));
  });

  test("the first in line waits on recent asks only HEAD_PATIENCE_MS, then stops the least recently asked watcher that predates it", () => {
    const now = Date.now();
    for (let i = 0; i < 16; i++) seed(`w${String(i).padStart(2, "0")}`, { askedAt: now - (10 - i / 2) * MIN });
    const stop = () => { throw new Error("stopped before the head had waited"); };
    // Just joined: all 16 were asked in the last 15 minutes.
    expect(makeRoom(16, stop, now, new Set(), true, now)).toBeNull();
    // Waited past its patience: the oldest that predates it goes; one asked since it joined never does.
    seed("w00", { startedAt: 2, askedAt: now - 30_000 });
    expect(makeRoom(16, () => {}, now, new Set(), true, now - HEAD_PATIENCE_MS)?.map((w) => w.project)).toEqual(["w01"]);
  });

  test("a patient head stops its own run's idle programs even when its retries asked them after it joined the line", () => {
    const now = Date.now();
    // The run kept its place from an hour of retries; each retry re-asked its other programs a minute ago.
    for (const name of ["cli", "convex", "evals"]) seed(name, { askedAt: now - MIN });
    // Someone else's program, asked longer ago than the head's own but still after the head joined.
    seed("other", { askedAt: now - 2 * MIN });
    const protect = new Set(["cli", "convex", "evals"].map((name) => watchDir(`/wt/${name}`, name)));
    // Not yet patient: nothing asked in the last 15 minutes gives way.
    expect(makeRoom(4, () => {}, now, protect, true, now - MIN)).toBeNull();
    // Patient: one of the head's own idle programs gives way, never someone else's recent ask while those can.
    const evicted = makeRoom(4, () => {}, now, protect, true, now - 50 * MIN)?.map((w) => w.project);
    expect(evicted).toHaveLength(1);
    expect(evicted).not.toContain("other");
  });

  test("16 recently asked watchers and a queued head: the head starts once it has waited, no livelock", async () => {
    for (let i = 0; i < 16; i++) seed(`w${String(i).padStart(2, "0")}`, { askedAt: Date.now() - 5 * MIN });
    // The head has been in line (across asks that gave up and asked again) for longer than its patience.
    const dir = watchDir("/tree", "head");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/queued_at`, String(Date.now() - HEAD_PATIENCE_MS - 1));
    const killed: number[] = [];
    const start = (root: string, project: { name: string; tsconfig: string }) =>
      writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), errors: 0 });
    const r = await checkProject({ name: "head", tsconfig: "x" }, "/tree", { maxWatchers: 16, queueWaitMs: 5_000, kill: (pid) => killed.push(pid), start });
    expect(r).toMatchObject({ project: "head", started: true });
    expect(killed).toHaveLength(1);
  });

  test("under memory pressure a patient big head gets the machine from small watchers asked again and again (ct-113914)", () => {
    const now = Date.now();
    // Ashot's Main Mac, Dec 18: small watchers hold 7.4 GB (convex 0.1 GB into its pass), each re-asked a minute ago, and web needs 10 GB.
    const small: Record<string, number> = { cli: 2.0, mobile: 1.8, evals: 1.6, sim: 1.0, playground: 0.9 };
    for (const [name, gb] of Object.entries(small)) seed(name, { askedAt: now - MIN, peakRssBytes: gb * GB });
    // A pass someone is waiting on is never stopped, however long the head has waited.
    seed("convex", { askedAt: now - MIN, inProgress: true, firstFinishedAt: 1, peakRssBytes: 0 });
    const warm = (gb: number): Peak[] => [1, 2, 3].map((at) => ({ at, bytes: gb * GB, outcome: "clean" as const }));
    const cap = capacityFor({
      totalBytes: 64 * GB, maxWatchers: 16, env: {},
      needPeaks: () => warm(8), peaksOf: (w) => warm(small[w.project] ?? 0.1), learnedP95s: [2 * GB],
      measure: () => 0.1 * GB,
      watchers: listWatchers, memory: () => ({ availableBytes: 7 * GB, swapUsedBytes: 0, swapTotalBytes: 0, pressureLevel: 2 }),
    });
    expect(cap.pressure).toBe(true);
    expect(cap.budgetBytes).toBeCloseTo(7.4 * GB, -6);
    expect(cap.needBytes).toBe(10 * GB);
    // Just joined: the recently asked watchers keep their room.
    expect(makeRoom(cap, () => {}, now, new Set(), true, now)).toBeNull();
    // An hour in line: it still waits on convex's wanted pass, and stops every idle watcher so it runs beside nothing else.
    const evicted = makeRoom(cap, () => {}, now, new Set(), true, now - 60 * MIN);
    expect(evicted).toBeNull();
    seed("convex", { askedAt: now - MIN, inProgress: false, firstFinishedAt: 1, peakRssBytes: 0 });
    expect(makeRoom(cap, () => {}, now, new Set(), true, now - HEAD_PATIENCE_MS)?.map((w) => w.project).sort()).toEqual(["cli", "convex", "evals", "mobile", "playground", "sim"]);
    expect(listWatchers()).toEqual([]);
  });
});
