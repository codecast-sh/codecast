// ct-117025: a landing's driver was SIGKILLed with every other agent on its Mac while its runner was down (22:40Z,
// 2026-12-22). Its row read done, because its lead had been told it ended, so the resumed runner took it for finished:
// the station passed with no outcome and no reason, and the run ended "Not merged". The run then started a second driver
// while the first one's kill had expired unrun, so nothing had shown the first was gone.
import { describe, test, expect, beforeEach, afterEach, setSystemTime, spyOn } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import nodeOs from "node:os";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-wf-death-");

// Union's drive segment, with the edge its settle step hangs on.
const flow = (settle = "outcome = failure") => parseWorkflowSource(`digraph drive {
  start [shape=Mdiamond]
  drive [label="Drive the landing", backend=session, agent=claude, timeout=172800, prompt="land it"]
  settle [shape=parallelogram, script="true"]
  merged [shape=Msquare, label="Merged"]
  stopped [shape=Msquare, label="Not merged", stop="$drive.json.why $last_error"]
  start -> drive
  drive -> settle [condition="${settle}"]
  drive -> merged [condition="drive.json.outcome = merged"]
  drive -> stopped
  settle -> stopped
}`);

const MIN = 60_000;
const working = { work_state: "working", is_live: true, agent_status: "working" };
// A process that ended: its daemon says so on a row still beating, or the beat lapses. Its lead was told, so it reads done.
const dead = { work_state: "done", is_live: false, agent_status: "stopped" };
const merged = { state: "Merged ct-9", status: "done", at: 2, result: JSON.stringify({ outcome: "merged" }) };
const none = { state: null, status: null, at: null };
const stop = (over: Record<string, unknown> = {}) => ({ at: Date.now(), cause: "cli:kill", by: null, run_id: null, gone_at: null, machine_away: false, ...over });

describe("workflow/runner (a driver that dies)", () => {
  let tmpDir: string;
  let calls: Array<{ route: string; body: any }>;
  let reads: number;
  let restore: Array<() => void>;
  let rowAt: (n: number) => Record<string, unknown>;
  let pinAt: (n: number) => Record<string, unknown>;
  // Minutes that pass before each read of the driver, and what a read says of the wake.
  let minutesAt: (n: number) => number;
  let wakeStatus: () => string;
  let runStatus: () => string;
  let lines: string[];

  const kills = () => calls.filter((c) => c.route === "/cli/sessions/kill");
  const wakes = () => calls.filter((c) => c.route === "/cli/messages/send" && c.body.to === "conv_hand");
  const spawns = () => calls.filter((c) => c.route === "/cli/spawn").length;
  const reached = (id: string) => calls.some((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === id);
  const failReason = () => String(calls.find((c) => c.body.run_status === "failed")?.body.fail_reason ?? "");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-death-"));
    calls = [];
    reads = 0;
    lines = [];
    minutesAt = () => 0;
    wakeStatus = () => "delivered";
    runStatus = () => "running";
    pinAt = () => none;
    let shift = 0;
    const realAwake = performance.now.bind(performance);
    const awake = spyOn(performance, "now").mockImplementation(() => realAwake() + shift);
    const load = spyOn(nodeOs, "loadavg").mockReturnValue([0, 0, 0]);
    const origFetch = globalThis.fetch;
    const origLog = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/spawn") return reply({ conversation_id: "conv_new", short_id: "jx7new" });
      if (route === "/cli/inbox") {
        const id = body.session_ids[0];
        if (id === "conv_new") return reply({ sessions: [{ id, message_count: 5, work_state: "done", is_live: true, agent_status: "idle" }] });
        reads++;
        const passed = minutesAt(reads) * MIN;
        if (passed) { setSystemTime(new Date(Date.now() + passed)); shift += passed; }
        return reply({ sessions: [{ id, message_count: 25, ...rowAt(reads) }] });
      }
      if (route === "/cli/sessions/state/get") return reply(body.session === "conv_new" ? merged : pinAt(reads));
      if (route === "/cli/messages/status") return reply({ sends: [{ created_at: Date.now(), status: wakeStatus() }] });
      if (route === "/cli/workflow-runs/poll-gate") return reply({ status: runStatus() });
      if (route === "/cli/work/get") return reply({ short_id: "ct-9", status: "in_progress" });
      return reply({ ok: true });
    }) as typeof fetch;
    restore = [() => awake.mockRestore(), () => load.mockRestore(), () => { globalThis.fetch = origFetch; console.log = origLog; }];
  });
  afterEach(() => {
    for (const f of restore) f();
    setSystemTime();
    fs.rmSync(tmpDir, { recursive: true });
  });

  // The driver the run is on: reattached, as after its runner restarts (`mid`), so its first read is the runner's own.
  const run = (g = flow(), over: Record<string, unknown> = {}) => runWorkflow(g, {
    cwd: tmpDir, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, reviveGraceMs: 20 * MIN,
    resumed: { node_id: "drive", hands: { drive: "conv_hand" } }, ...over,
  } as unknown as RunOptions);

  test("a driver whose process died with nothing pinned is woken, and when it cannot come back its station fails with why", async () => {
    minutesAt = (n) => n > 3 ? 10 : 0;
    rowAt = (n) => n < 3 ? working : !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", gone_at: n > 12 ? Date.now() : null }) };
    expect(await run()).toBe("failed");
    expect(wakes().length).toBe(1);
    expect(reached("settle")).toBe(true);
    expect(reads).toBeGreaterThan(12); // not before its machine said the process is gone
    expect(failReason()).toContain("died before it pinned an outcome and did not come back when woken; its process is confirmed gone");
  }, 30000);

  test("a driver that dies again each time it is brought back is given up", async () => {
    minutesAt = () => 2;
    // Up for one read in every eight, then down again.
    rowAt = (n) => n < 3 ? working : kills().length ? { ...dead, stopped: stop({ run_id: "run-1", gone_at: 1 }) } : n % 8 === 0 ? working : dead;
    expect(await run()).toBe("failed");
    expect(wakes().length).toBe(3);
    expect(reached("settle")).toBe(true);
  }, 30000);

  test("a process its daemon reports stopped on a row still beating has not finished either", async () => {
    minutesAt = (n) => n > 3 ? 3 : 0;
    rowAt = (n) => n < 3 ? working : n < 8 ? { ...dead, work_state: n % 2 ? "needs_input" : "done", is_live: true } : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 8 ? none : merged;
    expect(await run()).toBe("completed");
    expect(reached("merged")).toBe(true);
    expect(kills().length).toBe(0);
  }, 30000);

  test("a driver that pinned done before its process died, or before it was closed, counts as what it pinned", async () => {
    pinAt = () => merged;
    for (const end of [{ ...dead, thread_state_status: "done" }, { ...dead, thread_state_status: "done", stopped: stop({ by: "Ashot" }) }]) {
      reads = 0;
      calls = [];
      rowAt = (n) => n < 3 ? working : end;
      expect(await run()).toBe("completed");
      expect(reached("merged")).toBe(true);
      expect(wakes().length).toBe(0);
    }
  }, 30000);

  test("a driver whose machine is offline is never given up, and nothing starts beside it", async () => {
    minutesAt = (n) => n > 3 && n < 40 ? 30 : 0;
    wakeStatus = () => "pending";
    rowAt = (n) => n < 3 ? working : n < 40 ? dead : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 40 ? none : merged;
    expect(await run()).toBe("completed");
    expect([kills().length, spawns()]).toEqual([0, 0]);
  }, 30000);

  test("a driver still starting is not dead", async () => {
    minutesAt = (n) => n < 6 ? 2 : 0;
    rowAt = (n) => n < 6 ? { message_count: 0, work_state: "idle", is_live: false } : n < 8 ? working : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 8 ? none : merged;
    const spawnsIt = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => String(url).endsWith("/cli/spawn") ? new Response(JSON.stringify({ conversation_id: "conv_hand", short_id: "jx7hand" })) : spawnsIt(url, init)) as typeof fetch;
    expect(await run(flow(), { resumed: undefined })).toBe("completed");
    expect([kills().length, wakes().length]).toEqual([0, 0]);
  }, 30000);

  test("a driver somebody stopped ends the run with who did, past an edge that only asks about the outcome", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "session jx7c9dk (Ashot)", cause: "cli:kill" }) };
    expect(await run()).toBe("failed");
    expect(reached("settle")).toBe(false);
    expect(failReason()).toContain("stopped by session jx7c9dk (Ashot)");
    expect([wakes().length, spawns()]).toEqual([0, 0]);
  }, 30000);

  test("a flow reads who stopped its driver as <station>.stopped_by", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    expect(await run(flow("drive.stopped_by = Ashot"))).toBe("failed");
    expect(reached("settle")).toBe(true);
  }, 30000);

  test("a stop its record cannot name, and a close, are deliberate too", async () => {
    for (const cause of ["unknown", "closeSession"]) {
      reads = 0;
      calls = [];
      rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ cause }) };
      expect(await run()).toBe("failed");
      expect(reached("settle")).toBe(false);
    }
  }, 30000);

  test("a run cancelled under its driver ends as cancelled, not as a dead station", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ run_id: "run-1", cause: "station_ended" }) };
    runStatus = () => reads < 3 ? "running" : "failed";
    await run();
    expect(reached("settle")).toBe(false);
    expect(calls.some((c) => c.body.node_id === "drive" && c.body.node_status === "failed")).toBe(false);
  }, 30000);

  // The runner restarts and finds the driver it left dead: the second driver waits for word that the first is gone.
  test("a resumed run starts no second driver until the first one's machine says it is gone", async () => {
    minutesAt = () => 2;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", gone_at: reads > 20 ? Date.now() : null }) };
    expect(await run()).toBe("completed");
    expect(spawns()).toBe(1);
    expect(reads).toBeGreaterThan(20);
    expect(kills().length).toBeGreaterThan(1); // a kill expires after five minutes, so it is asked again
  }, 30000);

  test("a first driver nobody can show is gone stops the run instead of getting a second", async () => {
    minutesAt = () => 2;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
    expect(await run()).toBe("failed");
    expect([spawns(), reached("settle")]).toEqual([0, false]);
    expect(failReason()).toContain("not confirmed");
  }, 30000);

  test("a driver stopped by a person while the runner was down is not started again, until the run is resumed anew", async () => {
    const at = Date.now();
    rowAt = () => ({ ...dead, stopped: stop({ at, by: "Ashot", gone_at: at }) });
    expect(await run()).toBe("failed");
    expect([spawns(), failReason().includes("Ashot")]).toEqual([0, true]);
    calls = [];
    expect(await run(flow(), { resumed: { node_id: "drive", hands: { drive: "conv_hand" }, since: at + 1 } })).toBe("completed");
    expect(spawns()).toBe(1);
  }, 30000);
});
