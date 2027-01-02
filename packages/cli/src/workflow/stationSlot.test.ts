import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireFileSlot } from "../lockFile.js";
import { machineMemoryProbe } from "../watcherMemory.js";
import { diskProbe, type DiskSpace } from "../diskFull.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { parseWorkflowFile, parseWorkflowSource, validateWorkflow } from "./parser.js";
import { runWorkflow } from "./runner.js";
import { NO_SLOT, withStationSlot } from "./stationSlot.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates.js";
import { onlySessionsLeft, placeUntilSessions, roundWaitWords, runRoundInLine, withRoundPlace } from "./roundPlace.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { machineSlotDir } from "../machineSlot.js";
import type { WorkflowNode } from "./types.js";

isolateCodecastDirEachTest("cast-station-slot-");

const node = (over: Partial<WorkflowNode> = {}): WorkflowNode => ({ id: "local_ci", label: "Local CI", shape: "parallelogram", type: "command", script: "true", machine_slot: "local_ci", timeout: 20, ...over });

const realProbe = machineMemoryProbe.read;
const realDisk = diskProbe.read;
let logs: string[] = [];
const realLog = console.log;
beforeEach(() => {
  logs = [];
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  machineMemoryProbe.read = () => null;
  diskProbe.read = () => null;
  process.env.CAST_LOCAL_CI_MAX = "2";
});
afterEach(() => {
  console.log = realLog;
  machineMemoryProbe.read = realProbe;
  diskProbe.read = realDisk;
  delete process.env.CAST_LOCAL_CI_MAX;
});

/** Both of local_ci's places, held by this (live) process until released. */
async function fillSlots(): Promise<() => void> {
  const held = [await acquireFileSlot(machineSlotDir("local_ci"), 2), await acquireFileSlot(machineSlotDir("local_ci"), 2)];
  return () => held.forEach((r) => r());
}

describe("a station's machine slot", () => {
  test("admits at most the cap of contenders across processes, and the one over it runs when a place frees", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-contenders-"));
    const log = path.join(dir, "log");
    const script = path.join(dir, "contender.ts");
    fs.writeFileSync(script, `
      import * as fs from "node:fs";
      import { machineMemoryProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../watcherMemory.ts"))};
      import { withStationSlot } from ${JSON.stringify(path.resolve(import.meta.dir, "stationSlot.ts"))};
      import { diskProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../diskFull.ts"))};
      machineMemoryProbe.read = () => null;
      diskProbe.read = () => null;
      const node = { id: "local_ci", label: "Local CI", shape: "parallelogram", type: "command", script: "true", machine_slot: "local_ci", timeout: 60 };
      const outcome = await withStationSlot(node, {}, async () => {
        fs.appendFileSync(${JSON.stringify(log)}, "start " + Date.now() + "\\n");
        await Bun.sleep(1500);
        fs.appendFileSync(${JSON.stringify(log)}, "end " + Date.now() + "\\n");
        return "success";
      });
      process.stdout.write(outcome);
    `);
    const env = { ...process.env, CAST_LOCAL_CI_MAX: "2" };
    const procs = [0, 1, 2].map(() => Bun.spawn(["bun", script], { env, stdout: "pipe", stderr: "pipe" }));
    const outs = await Promise.all(procs.map((p) => new Response(p.stdout).text()));
    await Promise.all(procs.map((p) => p.exited));
    expect(outs.map((o) => o.trim().split("\n").pop())).toEqual(["success", "success", "success"]);
    // The one over the cap said it waited, and why.
    expect(outs.filter((o) => o.includes("waiting to run Local CI: all 2 local_ci slots on this machine are taken"))).toHaveLength(1);
    // Walk the starts and ends in time order: never more than two inside at once, and two did run side by side.
    const events = fs.readFileSync(log, "utf-8").trim().split("\n").map((l) => l.split(" ")).map(([k, t]) => ({ k, t: Number(t) }));
    expect(events.filter((e) => e.k === "start")).toHaveLength(3);
    let inside = 0, most = 0;
    for (const e of events.sort((a, b) => a.t - b.t || (a.k === "end" ? -1 : 1))) {
      inside += e.k === "start" ? 1 : -1;
      most = Math.max(most, inside);
    }
    expect(most).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("a place whose holder died is taken at once", async () => {
    const dir = machineSlotDir("local_ci");
    fs.mkdirSync(dir, { recursive: true });
    for (const i of [0, 1]) fs.writeFileSync(path.join(dir, `slot-${i}.lock`), JSON.stringify({ pid: 999_999, at: Date.now() }));
    let ran = false;
    const outcome = await withStationSlot(node({ timeout: 2 }), {}, async () => { ran = true; return "success"; });
    expect(outcome).toBe("success");
    expect(ran).toBe(true);
  });

  test("a station that waits its timeout without a place ends no_slot, saying why, and never runs", async () => {
    const release = await fillSlots();
    const context: Record<string, string> = { "local_ci.exit_code": "1" };
    let ran = false;
    const outcome = await withStationSlot(node({ timeout: 1 }), context, async () => { ran = true; return "success"; });
    release();
    expect(outcome).toBe(NO_SLOT);
    expect(ran).toBe(false);
    expect(context["local_ci.output"]).toBe("Local CI did not run: all 2 local_ci slots on this machine stayed taken for 1s (no_slot).");
    // A stale exit code from an earlier visit must not route this one.
    expect(context["local_ci.exit_code"]).toBeUndefined();
    expect(logs.join("\n")).toContain("waiting to run Local CI: all 2 local_ci slots on this machine are taken");
  });

  test("a machine short of memory admits one holder, never none", async () => {
    machineMemoryProbe.read = () => ({ availableBytes: 0, swapUsedBytes: 0, swapTotalBytes: 0, pressureLevel: 4 });
    // Nobody holds a place: pressure that outlasted every holder would otherwise starve them all.
    let ran = false;
    expect(await withStationSlot(node({ timeout: 1 }), {}, async () => { ran = true; return "success"; })).toBe("success");
    expect(ran).toBe(true);
    // One holder already: the second waits out its timeout, though the cap has a place left.
    const one = await acquireFileSlot(machineSlotDir("local_ci"), 2);
    try {
      const context: Record<string, string> = {};
      expect(await withStationSlot(node({ timeout: 1 }), context, async () => "success")).toBe(NO_SLOT);
      expect(context["local_ci.output"]).toContain("the machine stayed short of memory");
    } finally {
      one();
    }
  });

  describe("a disk short of room (ct-116849)", () => {
    const MB = 1024 ** 2;
    const GB = 1024 ** 3;
    // offload-2's 290 GB disk, which reached 41 MB free on Dec 22; its floor is 14.5 GB (5%, under the 15 GB cap).
    const disk = (free: number): DiskSpace => ({ free, size: 290 * GB });

    test("Local CI waits with no place, says why, and runs once the disk has room", async () => {
      diskProbe.read = () => disk(41 * MB);
      let ran = false;
      const running = withStationSlot(node({ timeout: 60 }), {}, async () => { ran = true; return "success"; });
      const waited = () => logs.some((l) => l.includes("waiting to run Local CI: the disk is short of room (disk 100% full, 41 MB free; new work waits for 14.5 GB free)"));
      for (const until = Date.now() + 5_000; !waited() && Date.now() < until; ) await Bun.sleep(50);
      expect(waited()).toBe(true);
      expect(ran).toBe(false);
      diskProbe.read = () => disk(100 * GB);
      // The waiter reads the disk again with the memory, every 10s.
      expect(await running).toBe("success");
      expect(ran).toBe(true);
    }, 30_000);

    test("a wait the disk outlasts ends no_slot, naming what is free and what it waits for", async () => {
      diskProbe.read = () => disk(41 * MB);
      const context: Record<string, string> = {};
      let ran = false;
      expect(await withStationSlot(node({ timeout: 1 }), context, async () => { ran = true; return "success"; })).toBe(NO_SLOT);
      expect(ran).toBe(false);
      expect(context["local_ci.output"]).toBe("Local CI did not run: the disk stayed short of room (disk 100% full, 41 MB free; new work waits for 14.5 GB free) for 1s (no_slot).");
    });

    test("a disk just above the floor, or one whose free space cannot be read, runs at once", async () => {
      diskProbe.read = () => disk(14.5 * GB + MB);
      expect(await withStationSlot(node({ timeout: 1 }), {}, async () => "success")).toBe("success");
      // A failed statfs says nothing about the disk: holding on it would stop Local CI with nothing that lifts the hold.
      diskProbe.read = () => null;
      expect(await withStationSlot(node({ timeout: 1 }), {}, async () => "success")).toBe("success");
    });

    test("a Local CI run already holding its place goes on when the disk fills under it", async () => {
      expect(await withStationSlot(node({ timeout: 1 }), {}, async () => {
        diskProbe.read = () => disk(41 * MB);
        await Bun.sleep(200);
        return "success";
      })).toBe("success");
    });

    test("only Local CI waits on the disk; a worktree's checkout is refused at acquire instead", async () => {
      diskProbe.read = () => disk(41 * MB);
      expect(await withStationSlot(node({ machine_slot: "materialize", timeout: 1 }), {}, async () => "success")).toBe("success");
    });
  });

  test("a run cancelled while the station waits for a place never starts it", async () => {
    const release = await fillSlots();
    const context: Record<string, string> = {};
    let ran = false;
    let asked = 0;
    const started = Date.now();
    try {
      const outcome = await withStationSlot(node({ timeout: 30 }), context, async () => { ran = true; return "success"; }, { watch: { ended: async () => ++asked >= 2, everyMs: 100 } });
      expect(outcome).toBe("failure");
    } finally {
      release();
    }
    expect(ran).toBe(false);
    // Given up on the cancel, not on its 30s timeout.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(context["local_ci.output"]).toBe("Local CI did not run: the run ended while it waited for a local_ci place.");
  });

  test("the wait spends none of the station's timeout: its clock starts when it holds a place", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-clock-"));
    // Waits ~1.5s for a place, then runs 1.5s: 3s in all against a 2s timeout, which only the script's own time counts.
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      ci [shape=parallelogram, machine_slot="local_ci", timeout=2, script="sleep 1.5; echo ran"]
      exit [shape=Msquare]
      start -> ci
      ci -> exit [condition="outcome = success"]
    }`, root);
    const release = await fillSlots();
    setTimeout(release, 1500);
    expect(await runWorkflow(g, { cwd: root })).toBe("completed");
    expect(logs.join("\n")).toContain("waiting to run ci");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("no_slot goes where the station's no_slot= says, never down its edges", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-route-"));
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      ci [shape=parallelogram, machine_slot="local_ci", no_slot="left", timeout=1, script="echo ran-ci"]
      left [shape=parallelogram, script="echo left-to-ci"]
      exit [shape=Msquare]
      start -> ci
      ci -> exit
      left -> exit
    }`, root);
    const release = await fillSlots();
    try {
      expect(await runWorkflow(g, { cwd: root })).toBe("completed");
    } finally {
      release();
    }
    const said = logs.join("\n");
    expect(said).toContain("left-to-ci");
    expect(said).not.toContain("ran-ci");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("without no_slot= a wait that runs out stops the run there, even with a plain edge on", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-stop-"));
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      ci [shape=parallelogram, machine_slot="local_ci", timeout=1, script="echo ran-ci"]
      after [shape=parallelogram, script="echo went-on"]
      exit [shape=Msquare]
      start -> ci -> after -> exit
    }`, root);
    const release = await fillSlots();
    try {
      expect(await runWorkflow(g, { cwd: root })).toBe("failed");
    } finally {
      release();
    }
    expect(logs.join("\n")).not.toContain("went-on");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a fan-out branch that waits out its place is reported failed, saying why, as the fan-in counts it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-fanout-"));
    const reports: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json().catch(() => ({}));
        if (new URL(req.url).pathname === "/cli/workflow-runs/progress") reports.push(body as Record<string, unknown>);
        return Response.json({});
      },
    });
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      split [shape=component]
      ci    [shape=parallelogram, machine_slot="local_ci", timeout=1, script="echo ran-ci"]
      other [shape=parallelogram, script="echo other"]
      join  [shape=tripleoctagon]
      exit  [shape=Msquare]
      start -> split
      split -> ci
      split -> other
      ci -> join
      other -> join
      join -> exit
    }`, root);
    const release = await fillSlots();
    try {
      expect(await runWorkflow(g, { cwd: root, runId: "run-fan", apiToken: "tok", convexSiteUrl: `http://127.0.0.1:${server.port}` })).toBe("failed");
    } finally {
      release();
      server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
    const ci = reports.find((r) => r.node_id === "ci" && r.outcome === NO_SLOT);
    expect(ci?.node_status).toBe("failed");
    expect(String(ci?.result_preview)).toContain("ci did not run: all 2 local_ci slots on this machine stayed taken");
    expect(String(ci?.result_preview)).toContain(`(${NO_SLOT})`);
    expect(reports.find((r) => r.node_id === "other" && r.outcome === "success")?.node_status).toBe("completed");
  });

  // A Ctrl-C at a runner holding a place: the lock's own handler re-raised the signal after removing every listener,
  // so the process died before the runner's handler recorded the run stopped, and before any exit listener ran.
  test("a Ctrl-C while a station holds its place reports the run stopped, runs the exit, and frees the place", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-sigint-"));
    const holding = path.join(dir, "holding");
    const exited = path.join(dir, "exited");
    const reports: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json().catch(() => ({}));
        if (new URL(req.url).pathname === "/cli/workflow-runs/progress") reports.push(body as Record<string, unknown>);
        return Response.json({});
      },
    });
    const script = path.join(dir, "runner.ts");
    fs.writeFileSync(script, `
      import * as fs from "node:fs";
      import { machineMemoryProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../watcherMemory.ts"))};
      import { parseWorkflowSource } from ${JSON.stringify(path.resolve(import.meta.dir, "parser.ts"))};
      import { runWorkflow, stopRunOnSignals } from ${JSON.stringify(path.resolve(import.meta.dir, "runner.ts"))};
      import { diskProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../diskFull.ts"))};
      machineMemoryProbe.read = () => null;
      diskProbe.read = () => null;
      process.on("exit", () => fs.writeFileSync(${JSON.stringify(exited)}, "1"));
      const g = parseWorkflowSource(\`digraph g {
        start [shape=Mdiamond]
        ci [shape=parallelogram, machine_slot="local_ci", timeout=60, script="echo 1 > ${holding}; sleep 60"]
        exit [shape=Msquare]
        start -> ci -> exit
      }\`, ${JSON.stringify(dir)});
      const options = { cwd: ${JSON.stringify(dir)}, runId: "run-sigint", apiToken: "tok", convexSiteUrl: "http://127.0.0.1:${server.port}" };
      stopRunOnSignals(options as any);
      await runWorkflow(g, options as any);
    `);
    const child = Bun.spawn(["bun", script], { cwd: dir, env: { ...process.env, CAST_LOCAL_CI_MAX: "2" }, stdout: "ignore", stderr: "ignore" });
    const { pollUntil } = await import("../test-helpers/pollUntil.js");
    const { listMachineSlots } = await import("../machineSlot.js");
    const holders = () => listMachineSlots().find((s) => s.name === "local_ci")!.running;
    try {
      await pollUntil(() => fs.existsSync(holding) && holders().length === 1, "the station to hold its place and run", { ms: 30_000 });
      child.kill("SIGINT");
      expect(await child.exited).toBe(130);
      expect(fs.existsSync(exited)).toBe(true);
      expect(reports.some((r) => r.run_status === "failed" && String(r.fail_reason).includes("stopped (SIGINT) at ci"))).toBe(true);
      expect(holders()).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("machine_slot= in a flow", () => {
  const graph = (attrs: string) => parseWorkflowSource(`digraph g {
    start [shape=Mdiamond]
    s [${attrs}]
    exit [shape=Msquare]
    start -> s -> exit
  }`);

  test("names a slot of this machine's caps, on a command station", () => {
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", machine_slot="local_ci"`))).toEqual([]);
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", machine_slot="local_cii"`))).toEqual([`s [machine_slot="local_cii"]: local_cii names no machine slot; the slots: local_ci, worktree, materialize, change_checks`]);
    // The typecheck watchers' count is a machine cap, but not one a station takes a place in.
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", machine_slot="check"`))).toEqual([`s [machine_slot="check"]: check names no machine slot; the slots: local_ci, worktree, materialize, change_checks`]);
    expect(validateWorkflow(graph(`prompt="Do it", machine_slot="local_ci"`))).toEqual([`s [machine_slot="local_ci"]: only a command station (shape=parallelogram), or a fan-out (shape=component) for its whole round, takes a machine slot`]);
  });

  test("no_slot= names a station of the flow, on a station that takes a machine slot", () => {
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", machine_slot="local_ci", no_slot="exit"`))).toEqual([]);
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", machine_slot="local_ci", no_slot="nowhere"`))).toEqual([`s [no_slot="nowhere"] names no station of this flow`]);
    expect(validateWorkflow(graph(`shape=parallelogram, script="true", no_slot="exit"`))).toEqual([`s [no_slot="exit"]: only a station that takes a machine slot (machine_slot=) can end no_slot`]);
  });

  test("a placed station still writes no edges of its own, a no_slot route included", () => {
    const files: Record<string, string> = {
      "/r/base.cast": `digraph base { start [shape=Mdiamond] a [shape=parallelogram, script="true"] exit [shape=Msquare] start -> a -> exit }`,
      "/r/ok.cast": `digraph v { graph [extends="base.cast"] n [before="a", shape=parallelogram, script="true", machine_slot="local_ci", no_slot="exit"] }`,
      "/r/edge.cast": `digraph v { graph [extends="base.cast"] n [before="a", shape=parallelogram, script="true", machine_slot="local_ci"] n -> exit [condition="outcome = no_slot"] }`,
    };
    const read = (abs: string) => files[abs] ?? null;
    const ok = parseWorkflowFile("/r/ok.cast", { read });
    expect(ok.nodes.get("n")!.no_slot).toBe("exit");
    expect(validateWorkflow(ok)).toEqual([]);
    expect(() => parseWorkflowFile("/r/edge.cast", { read })).toThrow("n is placed with before= and also routed here");
  });
});

test("a limit lowered while a Local CI waits holds for it: a place freed above the new limit does not start it", async () => {
  const first = await acquireFileSlot(machineSlotDir("local_ci"), 2);
  const second = await acquireFileSlot(machineSlotDir("local_ci"), 2);
  let ran = false;
  const waiting = withStationSlot(node({ timeout: 60 }), {}, async () => { ran = true; return "success"; });
  await pollUntil(() => logs.some((l) => l.includes("waiting to run")), "it to wait", { ms: 10_000 });
  process.env.CAST_LOCAL_CI_MAX = "1";
  // The waiter reads the limit again every 10 s (machineSlot.ts PRESSURE_RECHECK_MS).
  await new Promise((r) => setTimeout(r, 11_000));
  first();
  await new Promise((r) => setTimeout(r, 3_000));
  expect(ran).toBe(false);
  second();
  expect(await waiting).toBe("success");
  expect(ran).toBe(true);
}, 60_000);

describe("a fan-out's round place", () => {
  const SLOT = "change_checks";
  const fan = (over: Partial<WorkflowNode> = {}): WorkflowNode => ({ id: "checks", label: "Checks", shape: "component", type: "parallel_fanout", machine_slot: SLOT, ...over });
  beforeEach(() => { process.env.CAST_CHANGE_CHECKS_MAX = "1"; });
  afterEach(() => { delete process.env.CAST_CHANGE_CHECKS_MAX; });

  /** A round that waits, with what its page was told; `go` is when it has run. */
  function round(tag: string, order: string[], o: { returning?: boolean; first?: () => string | null; ended?: () => boolean } = {}) {
    const said: (string | null)[] = [];
    const done = withRoundPlace(fan(), async () => { order.push(tag); return "success" as const; }, {
      what: tag, machine: () => "Box", returning: !!o.returning, first: o.first ?? (() => null), say: (l) => said.push(l),
      watch: o.ended ? { ended: async () => o.ended!(), everyMs: 50 } : undefined,
    });
    return { said, done };
  }

  test("waits in line, says its place, and lets a returning round and one put first go ahead", async () => {
    const held = await acquireFileSlot(machineSlotDir(SLOT), 1);
    const order: string[] = [];
    let by: string | null = null;
    const one = round("one", order);
    await pollUntil(() => one.said.at(-1)?.includes("1st in line") ?? false, "one to be first in line", { ms: 10_000 });
    const back = round("back", order, { returning: true });
    await pollUntil(() => one.said.at(-1)?.includes("2nd in line") ?? false, "the returning round to pass it", { ms: 10_000 });
    const late = round("late", order, { first: () => by });
    await pollUntil(() => late.said.at(-1)?.includes("3rd in line") ?? false, "late to be third", { ms: 10_000 });
    by = "Ada";
    await pollUntil(() => late.said.at(-1)?.includes("1st in line, put first by Ada") ?? false, "late to be put first", { ms: 10_000 });
    expect(order).toEqual([]);
    held();
    expect(await Promise.all([one.done, back.done, late.done])).toEqual(["success", "success", "success"]);
    expect(order).toEqual(["late", "back", "one"]);
    // The line is taken back once the round starts, and the place is free after the last one.
    expect(late.said.at(-1)).toBeNull();
    (await acquireFileSlot(machineSlotDir(SLOT), 1, { waitMs: 0 }))();
  }, 60_000);

  test("a run that ends while it waits never starts its round", async () => {
    const held = await acquireFileSlot(machineSlotDir(SLOT), 1);
    const order: string[] = [];
    let over = false;
    const r = round("gone", order, { ended: () => over });
    await pollUntil(() => r.said.length > 0, "it to wait", { ms: 10_000 });
    over = true;
    expect(await r.done).toBeNull();
    expect(order).toEqual([]);
    held();
  }, 30_000);

  test("a machine set to none keeps a round waiting and says why", async () => {
    process.env.CAST_CHANGE_CHECKS_MAX = "0";
    const order: string[] = [];
    let over = false;
    const r = round("none", order, { ended: () => over });
    await pollUntil(() => r.said.length > 0, "it to wait", { ms: 10_000 });
    expect(r.said[0]).toBe("Waiting for room on Box: 1st in line (this machine takes no check rounds of change runs now)");
    over = true;
    expect(await r.done).toBeNull();
    expect(order).toEqual([]);
  }, 30_000);

  test("the run's page hears the machine by its name, each place, and who put the run first", async () => {
    const held = await acquireFileSlot(machineSlotDir(SLOT), 1);
    const told: string[] = [];
    let by: string | null = null;
    const done = runRoundInLine(fan(), async () => "success" as const, { what: "r", returning: false, watch: {}, first: () => by, list: async () => ({ runs: [{ runner_device_name: "Worker 9" }] }), report: async (l) => { told.push(l); } });
    await pollUntil(() => told.length === 1, "its place to be told", { ms: 10_000 });
    by = "Ada";
    await pollUntil(() => told.length === 2, "who put it first to be told", { ms: 10_000 });
    held();
    expect(await done).toBe("success");
    const full = "(all 1 change_checks slots on this machine are taken)";
    expect(told).toEqual([`Waiting for room on Worker 9: 1st in line ${full}`, `Waiting for room on Worker 9: 1st in line, put first by Ada ${full}`, "Put first in line by Ada"]);
    // One already over joins no line.
    expect(await runRoundInLine(fan(), async () => "success", { what: "r", returning: false, watch: { ended: async () => true }, first: () => null, list: async () => null, report: async () => {} })).toBeNull();
  }, 30_000);

  test("places read in words", () => {
    expect([0, 1, 2, 3, 10, 11, 12, 20].map((ahead) => roundWaitWords({ machine: "M", ahead, why: "w" }).match(/: (\S+) in/)![1])).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st"]);
  });

  test("a flow's branches run only once the round has its place, which is free again after them", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-round-"));
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      checks [shape=component, machine_slot="change_checks"]
      a [shape=parallelogram, script="echo ran-a"]
      b [shape=parallelogram, script="echo ran-b"]
      both [shape=tripleoctagon]
      after [shape=parallelogram, script="ls ${machineSlotDir(SLOT)} | grep -c lock || echo no-place-held"]
      exit [shape=Msquare]
      start -> checks
      checks -> a
      checks -> b
      a -> both
      b -> both
      both -> after -> exit
    }`, root);
    expect(validateWorkflow(g)).toEqual([]);
    const held = await acquireFileSlot(machineSlotDir(SLOT), 1);
    const running = runWorkflow(g, { cwd: root });
    await pollUntil(() => logs.some((l) => l.includes("1st in line")), "the round to wait", { ms: 15_000 });
    expect(logs.join("\n")).not.toContain("ran-a");
    held();
    expect(await running).toBe("completed");
    const said = logs.join("\n");
    for (const w of ["ran-a", "ran-b", "no-place-held"]) expect(said).toContain(w);
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("a round whose review is parked gives its place back once its commands are done, and goes on without one", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-parked-"));
    const go = path.join(root, "go");
    const flow = (tag: string, script: string) => parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      checks [shape=component, machine_slot="change_checks"]
      local [shape=parallelogram, script="${script}"]
      review [label="Review", backend=session, agent=claude, prompt="review ${tag}"]
      both [shape=tripleoctagon]
      exit [shape=Msquare]
      start -> checks
      checks -> local
      checks -> review
      local -> both
      review -> both
      both -> exit
    }`, root);
    const free = async () => { try { (await acquireFileSlot(machineSlotDir(SLOT), 1, { waitMs: 0 }))(); return true; } catch { return false; } };
    // The first run's review sits on a usage limit until `parked` is lifted; every other review answers at once.
    let parked = true;
    let looks = 0;
    let spawned = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/spawn") return reply({ conversation_id: `conv_${++spawned}`, short_id: `jx${spawned}` });
      if (route === "/cli/inbox") {
        const id = body.session_ids?.[0];
        if (id === "conv_1" && parked) { looks++; return reply({ sessions: [{ id, work_state: "needs_input", is_live: true, agent_status: "idle", message_count: 4, blocked_on: "limit" }] }); }
        return reply({ sessions: [{ id, work_state: "done", thread_state_status: "done", is_live: false }] });
      }
      if (route === "/cli/sessions/state/get") return reply({ state: "done", status: "done" });
      return reply({ ok: true });
    }) as typeof fetch;
    const start = (g: ReturnType<typeof flow>, runId: string) => runWorkflow(g, { cwd: root, runId, runSession: `s_${runId}`, apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 5 });
    try {
      let firstOver = false;
      const first = start(flow("one", `until [ -e ${go} ]; do sleep 0.05; done`), "run-parked-1").finally(() => { firstOver = true; });
      await pollUntil(() => looks > 2, "the first review to be parked", { ms: 15_000 });
      // Its command still runs, so the place stays taken however long the review has waited.
      expect(await free()).toBe(false);
      const second = start(flow("two", "echo ran-two"), "run-parked-2");
      await pollUntil(() => logs.some((l) => l.includes("1st in line")), "the second run to wait", { ms: 15_000 });
      expect(logs.join("\n")).not.toContain("ran-two");
      fs.writeFileSync(go, "");
      expect(await second).toBe("completed");
      expect(logs.join("\n")).toContain("ran-two");
      expect(firstOver).toBe(false);
      // The parked round ends with another run in its old place, which it neither waits for nor frees.
      const other = await acquireFileSlot(machineSlotDir(SLOT), 1, { waitMs: 5_000 });
      parked = false;
      expect(await first).toBe("completed");
      expect(await free()).toBe(false);
      other();
      expect(await free()).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("the shipped check segment: three runs on a machine that takes one are checked one after the other", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-check-segment-"));
    const log = path.join(root, "log");
    const run = (tag: string) => {
      const g = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.check, root);
      g.nodes.get("verify")!.script = `echo start ${tag} >> ${log}; sleep 0.3; echo end ${tag} >> ${log}`;
      return runWorkflow(g, { cwd: root });
    };
    expect(await Promise.all(["one", "two", "three"].map(run))).toEqual(["completed", "completed", "completed"]);
    const lines = fs.readFileSync(log, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(6);
    for (let i = 0; i < 6; i += 2) expect(lines[i + 1]).toBe(lines[i]!.replace("start", "end"));
    expect(logs.some((l) => l.includes("in line"))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("only branches that load the machine keep a round's place", () => {
    const command = { ...fan(), id: "local", type: "command" } as WorkflowNode;
    const review = { ...fan(), id: "review", type: "agent", backend: "session" } as WorkflowNode;
    let given = 0;
    const ended = placeUntilSessions([command, review], () => { given++; });
    ended(review);
    expect(given).toBe(0);
    ended(command);
    expect(given).toBe(1);
    expect(onlySessionsLeft([command, review], [])).toBe(false);
    expect(onlySessionsLeft([command, review], ["local"])).toBe(true);
    // A fan-out of sessions alone keeps its place to the end: that is all its machine_slot= can mean.
    expect(onlySessionsLeft([review], [])).toBe(false);
  });

  test("a fan-out never names where no place goes", () => {
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      checks [shape=component, machine_slot="change_checks", no_slot="a"]
      a [shape=parallelogram, script="true"]
      exit [shape=Msquare]
      start -> checks -> a -> exit
    }`);
    expect(validateWorkflow(g).join("\n")).toContain("a check round waits for its machine slot until it has one");
  });
});
