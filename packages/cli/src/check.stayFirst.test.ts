/**
 * The shared typecheck's queue: the ask first in line keeps its place while a
 * first pass runs. Apart from check.capacity.test.ts, which is at its size.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { checkProject, COLD_BUILDS_ENV, listQueue, queueDir, readWatchState, STAY_FIRST_ENV, watchDir, watcherIdentity, writeWatchState } from "./check.js";
import { startWhenSlotFrees } from "./checkCapacity.js";
import { checkElsewhere } from "./checkElsewhere.js";
import { leavePlaces, QUEUE_HOLDER_ENV } from "./checkPlaces.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { machineMemoryProbe } from "./watcherMemory.js";

let isolation: IsolatedCodecastDir;
const realIdentity = watcherIdentity.matches;
const realMemory = machineMemoryProbe.read;
const realColdBuilds = process.env[COLD_BUILDS_ENV];
beforeEach(() => {
  isolation = isolateCodecastDir("cast-check-test-");
  // These tests stand in for a watcher with their own pid, and admit by the cap, never by this machine's memory.
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
  machineMemoryProbe.read = () => null;
});
afterEach(() => {
  isolation.restore();
  watcherIdentity.matches = realIdentity;
  machineMemoryProbe.read = realMemory;
  if (realColdBuilds === undefined) delete process.env[COLD_BUILDS_ENV];
  else process.env[COLD_BUILDS_ENV] = realColdBuilds;
});

// ct-119430: a check that had waited longest gave up after its 3 minutes, and the slot went to one further back before
// it had asked again.
describe("the ask first in line stays while a first pass runs", () => {
  const QUEUE_WAIT = 1_500;
  /** The last turn of the ask's wait: each takes the program's start.lock and lets it go. */
  const turnAt = () => fs.statSync(watchDir("/tree", "first")).mtimeMs;
  let started: string[];
  const start = (root: string, project: { name: string; tsconfig: string }) => {
    started.push(project.name);
    writeWatchState(watchDir(root, project.name), { pid: process.pid, project: project.name, tsconfig: project.tsconfig, root, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0, askedAt: Date.now() });
  };
  const running = () => writeWatchState(watchDir("/tree", "running"), { pid: process.pid, project: "running", tsconfig: "x", root: "/tree", startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
  const finish = () => writeWatchState(watchDir("/tree", "running"), { ...readWatchState(watchDir("/tree", "running"))!, inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0 });
  const ask = (name: string, o: { stayFirstMs?: number; budgetMs?: number; queueWaitMs?: number } = {}) => {
    const began = Date.now();
    return checkProject({ name, tsconfig: "x" }, "/tree", { start, maxWatchers: 16, budgetMs: 60_000, queueWaitMs: QUEUE_WAIT, ...o })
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
      await pollUntil(() => listQueue().length === 1, "the ask joining the queue");
      // Its first turn past the queue's wait, and one more after it.
      const past = Date.now() + QUEUE_WAIT;
      await pollUntil(() => turnAt() > past, "a turn past the queue's wait");
      const turn = turnAt();
      await pollUntil(() => turnAt() > turn + 500, "the turn after it");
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
    const both = Promise.all([ask("same", { queueWaitMs: 30_000 }), ask("same", { queueWaitMs: 30_000 })]);
    await pollUntil(() => listQueue().length === 2, "both asks joining the queue");
    finish();
    expect((await both).map((r) => r.kind)).toEqual(["answered", "answered"]);
    expect(started).toEqual(["same"]);
  }, 60_000);

  // Review of ct-119430: a newcomer in the seconds between two asks of one waiter saw an empty queue and started first.
  describe("a waiter that asks again keeps its place between asks", () => {
    let waiter: ReturnType<typeof Bun.spawn>;
    beforeEach(() => {
      waiter = Bun.spawn(["sleep", "120"]);
      process.env[QUEUE_HOLDER_ENV] = String(waiter.pid);
    });
    afterEach(() => {
      delete process.env[QUEUE_HOLDER_ENV];
      waiter.kill();
    });
    /** An ask of somebody else, who names no waiter. */
    const newcomer = async (name: string, queueWaitMs = QUEUE_WAIT) => {
      const held = process.env[QUEUE_HOLDER_ENV];
      delete process.env[QUEUE_HOLDER_ENV];
      try { return await ask(name, { queueWaitMs }); } finally { process.env[QUEUE_HOLDER_ENV] = held; }
    };
    const line = () => listQueue().map((t) => t.project);

    test("a newcomer in between waits behind it, and the next ask takes the slot", async () => {
      expect((await ask("first")).kind).toBe("busy");
      expect(line()).toEqual(["first"]);
      finish();
      expect((await newcomer("newcomer")).kind).toBe("busy");
      expect(started).toEqual([]);
      expect((await ask("first")).kind).toBe("answered");
      expect(started).toEqual(["first"]);
      expect(line()).toEqual([]);
    }, 60_000);

    test("a waiter that ended, by its own choice or not, gives way at once", async () => {
      expect((await ask("first")).kind).toBe("busy");
      const next = newcomer("next", 30_000);
      await pollUntil(() => line().join() === "first,next", "the newcomer behind the kept place");
      waiter.kill();
      await waiter.exited;
      finish();
      expect((await next).kind).toBe("answered");
      expect(started).toEqual(["next"]);
    }, 60_000);

    test("its place holds up no other program of its own", async () => {
      expect((await ask("first")).kind).toBe("busy");
      finish();
      expect((await ask("second")).kind).toBe("answered");
      expect(line()).toEqual(["first"]);
    }, 60_000);

    for (const checker of ["bun", "watcher"] as const) test(`${checker}: two holders agree when the first moves to another project`, async () => {
      const other = Bun.spawn(["sleep", "120"]);
      const savedCap = process.env.CAST_CHECK_BUN_RUNS;
      process.env.CAST_CHECK_BUN_RUNS = "1";
      if (checker === "bun") writeWatchState(watchDir("/tree", "running"), {
        ...readWatchState(watchDir("/tree", "running"))!, checker: "bun",
      });
      const pending: Promise<string>[] = [];
      const askDirect = (name: string, holder: number, queueWaitMs: number) => {
        process.env[QUEUE_HOLDER_ENV] = String(holder);
        const result = startWhenSlotFrees({ name, tsconfig: "x" }, "/tree", {
          start, note: () => {}, kill: () => {}, maxWatchers: 16,
          deadline: Date.now() + 30_000, queueWaitMs,
          ...(checker === "bun" ? { bunRun: 1 } : {}),
        }).then(() => "answered", (e) => e.kind as string);
        pending.push(result);
        return result;
      };
      try {
        expect(await askDirect("first", waiter.pid, 500)).toBe("busy");
        if (checker === "watcher") {
          // A place retained by a CLI from before the explicit flag.
          const file = listQueue()[0]!.file;
          const ticket = JSON.parse(fs.readFileSync(file, "utf-8"));
          delete ticket.retained;
          fs.writeFileSync(file, JSON.stringify(ticket));
        }
        const behind = askDirect("behind", other.pid, 12_000);
        await pollUntil(() => line().join() === "first,behind", "the second holder joining");
        // Free the one slot, then move the oldest holder onto another project.
        if (checker === "watcher") finish();
        if (checker === "bun") fs.rmSync(`${watchDir("/tree", "running")}/state.json`, { force: true });
        const next = askDirect("second", waiter.pid, 12_000);
        await pollUntil(() => started.length > 0, "a free slot claimed without the queue deadline", { ms: 5_000 });
        expect(started[0]).toBe("second");
        expect(await next).toBe("answered");
        // A's retained place remains between asks, still before the other holder.
        expect(line()).toEqual(["first", "behind"]);
        leavePlaces(() => false, waiter.pid);
        expect(await behind).toBe("answered");
      } finally {
        other.kill();
        await other.exited;
        await Promise.all(pending);
        if (savedCap === undefined) delete process.env.CAST_CHECK_BUN_RUNS;
        else process.env.CAST_CHECK_BUN_RUNS = savedCap;
      }
    }, 60_000);

    test("it is out of line while a host checks for it, back when the host has no answer, and gone with one", async () => {
      expect((await ask("first")).kind).toBe("busy");
      const seen: string[][] = [];
      const info = { cpus: 8, load1: 0, memTotalGb: 64, memAvailGb: 48, active: 0, slots: 4 } as never;
      await checkElsewhere(["first"], 4, {
        hosts: async () => [{ id: "host", info }], refusal: () => null, adopt: async () => ({}), note: () => {}, retire: async () => {},
        run: async () => { seen.push(line()); return { code: 2 }; },
      });
      expect([seen, line()]).toEqual([[[]], ["first"]]);
      leavePlaces((t) => t.project !== "first");
      expect(line()).toEqual([]);
    }, 60_000);
  });
});
