/** One `cast check` running its programs side by side: who may start beside whom, and what each verdict says (ct-117735). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { COLD_BUILDS_ENV, eventsPath, listQueue, listWatchers, queueDir, repoRoot, startIfSpare, watchDir, watcherIdentity, writeWatchState } from "./check.js";
import { repoOf } from "./checkCapacity.js";
import { runCheckCommand, type StandIn } from "./checkCommand.js";
import { CheckFailure } from "./checkOutcome.js";
import { sideBySide } from "./checkSideBySide.js";
import { queueMark } from "./stationQueue.js";
import { machineMemoryProbe,memoryMarginBytes, recordPeak } from "./watcherMemory.js";

const GB = 2 ** 30;
const TOTAL = 64 * GB;
let isolation: IsolatedCodecastDir;
const realProbe = { ...machineMemoryProbe };
const realIdentity = watcherIdentity.matches;
const realColdBuilds = process.env[COLD_BUILDS_ENV];
beforeEach(() => {
  isolation = isolateCodecastDir("cast-side-by-side-");
  process.env[COLD_BUILDS_ENV] = "4";
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
});
afterEach(() => {
  isolation.restore();
  Object.assign(machineMemoryProbe, realProbe);
  watcherIdentity.matches = realIdentity;
  if (realColdBuilds === undefined) delete process.env[COLD_BUILDS_ENV];
  else process.env[COLD_BUILDS_ENV] = realColdBuilds;
});

describe("the order programs run in", () => {
  const gate = () => { let open = () => {}; const until = new Promise<void>((r) => { open = r; }); return { open, until }; };

  test("others start beside the first once it is up, and none while it still queues", async () => {
    const log: string[] = [];
    const [up, done] = [gate(), gate()];
    const all = sideBySide(["a", "b", "c"], {
      everyMs: 5,
      spare: async (t) => { log.push(`spare ${t}`); return true; },
      run: async (t, isUp) => { log.push(`run ${t}`); if (t === "a") await up.until; isUp(); await done.until; },
    });
    await Bun.sleep(40);
    expect(log).toEqual(["run a"]);
    up.open();
    await Bun.sleep(40);
    expect(log).toEqual(["run a", "spare b", "run b", "spare c", "run c"]);
    done.open();
    await all;
  });

  test("with no spare slot they run in turn, each once", async () => {
    const log: string[] = [];
    await sideBySide(["a", "b", "c"], {
      everyMs: 2,
      spare: async () => false,
      run: async (t, up) => { up(); log.push(`+${t}`); await Bun.sleep(10); log.push(`-${t}`); },
    });
    expect(log).toEqual(["+a", "-a", "+b", "-b", "+c", "-c"]);
  });
});

describe("a slot to spare", () => {
  const NEED = 6 * GB;
  /** A machine with `free` beyond its margin; every program has a learned size, and its reservation is that x 1.25. */
  const machine = (free: number) => {
    Object.assign(machineMemoryProbe, { platform: "linux", totalBytes: () => TOTAL, read: () => ({ availableBytes: memoryMarginBytes(TOTAL) + free, swapUsedBytes: 0, swapTotalBytes: 0 }) });
    for (const p of ["a", "b", "first"]) for (const at of [1, 2, 3]) recordPeak(repoOf("/tree"), p, { at, bytes: NEED, outcome: "clean", root: "/tree" });
  };
  const started: string[] = [];
  beforeEach(() => { started.length = 0; });
  const start = (root: string, { name, tsconfig }: { name: string; tsconfig: string }) => {
    started.push(name);
    writeWatchState(watchDir(root, name), { pid: process.pid, project: name, tsconfig, root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
  };
  const offer = (name: string) => startIfSpare({ name, tsconfig: "x" }, "/tree", { start, note: () => {} });
  const ticket = (pid: number) => {
    fs.mkdirSync(queueDir(), { recursive: true });
    fs.writeFileSync(path.join(queueDir(), "other.json"), JSON.stringify({ pid, root: "/other", project: "web", at: Date.now() }));
  };

  test("room for one, two asked at once: only one starts", async () => {
    // Free memory never falls here, as it has not yet when a pass has just begun.
    machine(1.5 * NEED);
    const got = await Promise.all([offer("a"), offer("b")]);
    expect(got.filter(Boolean)).toHaveLength(1);
    expect(started).toHaveLength(1);
    // Nor does the second start on a later offer, while the first has yet to take its memory.
    expect(await offer(started[0] === "a" ? "b" : "a")).toBe(false);
    expect(started).toHaveLength(1);
  });

  test("room for two: both start", async () => {
    machine(3 * NEED);
    expect(await offer("a")).toBe(true);
    expect(await offer("b")).toBe(true);
    expect(started).toEqual(["a", "b"]);
  });

  test("nothing starts while another ask waits, and nothing is stopped to make room", async () => {
    machine(3 * NEED);
    ticket(process.ppid);
    expect(listQueue()).toHaveLength(1);
    expect(await offer("a")).toBe(false);
    fs.rmSync(path.join(queueDir(), "other.json"));
    machine(0.5 * NEED);
    writeWatchState(watchDir("/other", "idle"), { pid: process.pid, project: "idle", tsconfig: "x", root: "/other", startedAt: 1, inProgress: false, finishedAt: 1, firstFinishedAt: 1, errors: 0, askedAt: 1, peakRssBytes: 8 * GB });
    expect(await offer("a")).toBe(false);
    expect(listWatchers().map((w) => w.project)).toEqual(["idle"]);
    expect(started).toEqual([]);
  });

  test("with one first pass at a time, none starts beside another", async () => {
    process.env[COLD_BUILDS_ENV] = "1";
    machine(5 * NEED);
    start("/tree", { name: "first", tsconfig: "x" });
    expect(await offer("a")).toBe(false);
  });
});

describe("the verdicts of programs run side by side", () => {
  const answer = (project: string, errors = 0) => ({ project, errors, phantom: 0, phantomExamples: [], diagnostics: errors ? `${project}.ts(1,1): error TS1: no` : "", passAgeMs: 0, started: false, firstPass: true, globalTsc: false });
  const run = async (projects: string[], o: { json?: boolean; elsewhere?: boolean }, standIn: StandIn) => {
    const out: string[] = [];
    const real = { log: console.log, error: console.error, exit: process.exit };
    let code: number | undefined;
    console.log = (l: string) => { out.push(l); };
    console.error = (l: string) => { out.push(l); };
    process.exit = ((c: number) => { code = c; throw new Error("exit"); }) as typeof process.exit;
    try { await runCheckCommand(projects, o, standIn); } catch (err) { if ((err as Error).message !== "exit") throw err; } finally { Object.assign(console, { log: real.log, error: real.error }); process.exit = real.exit; }
    return { code, out: out.join("\n").replace(/\x1b\[[0-9;]*m/g, "") };
  };

  test("one program's errors, and another's failure, leave the rest their verdicts, in the order asked", async () => {
    let flying = 0, most = 0;
    const { code, out } = await run(["cli", "web", "convex"], { json: true }, {
      spare: async () => true,
      ask: async (target, _root, opts) => {
        opts.onUp?.();
        most = Math.max(most, ++flying);
        await Bun.sleep(target.name === "cli" ? 60 : 20);
        flying--;
        if (target.name === "web") throw new CheckFailure("its watcher died", "died");
        return answer(target.name, target.name === "convex" ? 2 : 0);
      },
    });
    expect(most).toBe(3);
    expect(code).toBe(1);
    expect(JSON.parse(out).map((r: { project: string; errors?: number; kind?: string }) => [r.project, r.errors ?? r.kind])).toEqual([["cli", 0], ["web", "died"], ["convex", 2]]);
  });

  test("a tsconfig whose base package is not installed ends with that, under the errors it caused", async () => {
    let hint = "";
    const said = spyOn(process.stderr, "write").mockImplementation((text) => { hint += text; return true; });
    try {
      const { code } = await run(["web"], {}, {
        ask: async (t) => ({ ...answer(t.name, 3), diagnostics: "app/a.tsx(24,5): error TS17004: Cannot use JSX unless the '--jsx' flag is provided.\ntsconfig.json(2,14): error TS6053: File 'expo/tsconfig.base' not found.\n" }),
      });
      expect(code).toBe(1);
    } finally { said.mockRestore(); }
    expect(hint).toContain("cd packages/web && bun install");
    expect(hint).toContain("extends expo/tsconfig.base, which is not installed here");
  });

  test("each program's line and event say how long it waited and ran, and whether it started from scratch", async () => {
    const { code, out } = await run(["cli", "web", "convex"], {}, {
      spare: async () => true,
      ask: async (t, _root, opts) => {
        if (t.name !== "cli") await Bun.sleep(700);
        if (t.name === "convex") throw new CheckFailure("still queued", "busy");
        opts.onUp?.();
        return { ...answer(t.name), passAgeMs: 1_000 };
      },
    });
    expect(code).toBe(75);
    expect(out).toMatch(/✓ cli: 0 errors \(pass 1s old\)/);
    expect(out).toMatch(/✓ web: 0 errors \(from scratch: own \ds, queued [1-9]\d*s, pass \ds\)/);
    const events = fs.readFileSync(eventsPath(), "utf-8");
    expect(events).toMatch(new RegExp(` answer web ${repoRoot()} scratch own \\ds, queued [1-9]`));
    // One that gave up in the queue waited longest of all, so it is on record too.
    expect(events).toMatch(new RegExp(` answer convex ${repoRoot()} busy own \\ds, queued [1-9]\\d*s, pass 0s`));
  });

  test("with one program in line for a slot, the others keep a place behind it instead of waiting it out one by one (ct-120092)", async () => {
    const asked: Array<[string, boolean | undefined]> = [];
    const place = "cli is first in line for a typecheck slot, waiting since 02:25 UTC";
    const ask = (line?: string): StandIn["ask"] => async (t, _root, opts) => {
      asked.push([t.name, opts.patient]);
      throw new CheckFailure("still queued", "busy", line ? { line } : {});
    };
    const none: StandIn["hosts"] = (_root, note) => ({ refusal: () => null, hosts: async () => [], adopt: async () => ({ why: "none", noOther: true }), run: async () => ({ code: 0 }), retire: async () => {}, note });
    const waiting = await run(["cli", "web", "convex"], { elsewhere: true }, { ask: ask(place), hosts: none });
    expect(asked).toEqual([["cli", true]]);
    expect(waiting.code).toBe(75);
    expect(waiting.out).toContain("cast: unjudged: cli web convex");
    expect(waiting.out).toContain(`cast: in line: ${place}`);
    for (const p of ["web", "convex"]) expect(Number(fs.readFileSync(path.join(watchDir(repoRoot(), p), "queued_at"), "utf-8"))).toBeGreaterThan(0);
    // One that waits for memory holds nobody else back, and an ordinary ask asks for each as before.
    asked.length = 0;
    expect((await run(["cli", "web"], { elsewhere: true }, { ask: ask(), hosts: none })).out).not.toContain("cast: in line:");
    expect((await run(["cli", "web"], {}, { ask: ask(place) })).out).not.toContain("cast: in line:");
    expect(asked).toEqual([["cli", true], ["web", true], ["cli", false], ["web", false]]);
  });

  test("a check's programs take one place in line when it starts, and one with a verdict gives its place up (ct-120092)", async () => {
    const placeOf = (p: string) => { try { return Number(fs.readFileSync(path.join(watchDir(repoRoot(), p), "queued_at"), "utf-8")); } catch { return null; } };
    let atStart: Array<number | null> = [];
    const none: StandIn["hosts"] = (_root, note) => ({ refusal: () => null, hosts: async () => [], adopt: async () => ({ why: "none", noOther: true }), run: async () => ({ code: 0 }), retire: async () => {}, note });
    const { out } = await run(["cli", "web"], { elsewhere: true }, { hosts: none, ask: async (t) => {
      if (t.name === "cli") {
        atStart = [placeOf("cli"), placeOf("web")];
        return answer(t.name, 0);
      }
      throw new CheckFailure("still queued", "busy", { line: "web is first in line for a typecheck slot, waiting since 02:25 UTC" });
    } });
    expect(atStart[0]).toBeGreaterThan(0);
    expect(atStart[1]).toBe(atStart[0]);
    expect([placeOf("cli"), placeOf("web")]).toEqual([null, atStart[1]]);
    expect(out).toContain("cast: unjudged: web");
  });

  test("a start beside another that breaks is that program's own failure, and the others keep their verdicts", async () => {
    const { code, out } = await run(["cli", "web"], {}, {
      spare: async () => { throw new Error("ENOSPC: no space left on device"); },
      ask: async (t, _root, opts) => {
        opts.onUp?.();
        await Bun.sleep(20);
        if (t.name === "web") throw new Error("ENOSPC: no space left on device");
        return answer(t.name);
      },
    });
    expect(code).toBe(70);
    expect(out).toContain("✓ cli: 0 errors");
    expect(out).toContain("✗ web: ENOSPC");
  });

  test("a program started beside one that has since finished is no pass an earlier ask left", async () => {
    const left = spyOn(queueMark, "leftRunning");
    try {
      let cliDone = () => {};
      const finished = new Promise<void>((r) => { cliDone = r; });
      const dir = watchDir(repoRoot(), "web");
      await run(["cli", "web"], { json: true }, {
        // cli answers while web's watcher is coming up, mid-pass.
        spare: async () => { writeWatchState(dir, { pid: process.pid, project: "web", tsconfig: "x", root: repoRoot(), startedAt: 1, inProgress: true }); cliDone(); await Bun.sleep(30); return true; },
        ask: async (t, _root, opts) => {
          opts.onUp?.();
          if (t.name === "cli") await finished;
          else fs.rmSync(dir, { recursive: true, force: true });
          return answer(t.name);
        },
      });
      expect(left).not.toHaveBeenCalled();
    } finally { left.mockRestore(); }
  });
});
