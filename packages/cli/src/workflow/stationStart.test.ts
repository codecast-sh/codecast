// ct-111637: Implement's spawn was shed by the backend ("Too many concurrent requests"), the station returned a bare
// failure, and the line's Implement routes only on its handoff, so the run ended on "no outgoing edge from implement".
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { machineDeathOf } from "@codecast/shared/contracts/lineWords";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { spawnShedWaits } from "./stationStart.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";

isolateCodecastDirEachTest("cast-wf-start-");

const SHED = "Too many concurrent requests in a short period of time. Spread out your requests out over time or throttle them to avoid errors.";
const PAUSED = "Evals (@evals) is paused: no new hands until a person resumes it";

// The line's Implement: its only edges route on the handoff.
const implementOnly = () => parseWorkflowSource(`digraph line {
  start [shape=Mdiamond]
  implement [label="Implement", backend=session, agent=claude, prompt="build it"]
  verify [shape=parallelogram, script="true"]
  stopped [shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> implement
  implement -> verify [condition="handoff = done"]
  implement -> stopped [condition="handoff = needs_context or handoff = blocked", label="cannot build"]
  verify -> exit
  stopped -> exit
}`);

describe("a station whose agent never starts", () => {
  let tmpDir: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let calls: Array<{ route: string; body: any }>;
  // How many spawns the backend refuses, and with what.
  let refusals: number;
  let refusal: string;
  // The task as the run reads it: still in review from an earlier hand's handoff when set.
  let task: Record<string, unknown>;
  const waits = spawnShedWaits.ms;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-start-"));
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    refusals = 0;
    refusal = SHED;
    task = { short_id: "ct-9", status: "in_progress" };
    spawnShedWaits.ms = [1, 1, 1];
    let spawns = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      calls.push({ route, body: JSON.parse(init?.body || "{}") });
      const reply = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (route === "/cli/spawn") return ++spawns <= refusals ? reply({ error: refusal }, 500) : reply({ conversation_id: "conv_hand", short_id: "jx7hand" });
      if (route === "/cli/inbox") return reply({ sessions: [{ id: "conv_hand", work_state: "done", is_live: false }] });
      if (route === "/cli/sessions/state/get") return reply({ state: "Built it", status: "done" });
      if (route === "/cli/work/get") return reply(task);
      return reply({ ok: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
    spawnShedWaits.ms = waits;
    fs.rmSync(tmpDir, { recursive: true });
  });

  const run = (extra: Partial<RunOptions> = {}) => runWorkflow(implementOnly(), { cwd: tmpDir, runId: "run-1", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra } as RunOptions);
  const spawns = () => calls.filter((c) => c.route === "/cli/spawn").length;
  const failReason = () => calls.find((c) => c.route === "/cli/workflow-runs/progress" && c.body.run_status === "failed")?.body.fail_reason;

  test("a spawn the backend shed for its load is sent again, and the station runs", async () => {
    refusals = 2;
    await run();
    expect(spawns()).toBe(3);
    expect(calls.some((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === "implement" && c.body.session_id === "jx7hand")).toBe(true);
  }, 20000);

  test("one shed on every try fails the run in its own words, not on a missing edge", async () => {
    refusals = Infinity;
    expect(await run()).toBe("failed");
    // The first try and one per wait, then it stops.
    expect(spawns()).toBe(4);
    expect(failReason()).toBe(`Implement: spawn failed: ${SHED}`);
    // The server reads it as a start the backend refused, and resumes the run there itself (machineDeaths.ts).
    expect(machineDeathOf(failReason())).toEqual({ kind: "no_start", station: null });
  }, 20000);

  test("a refusal that is a decision is not sent again", async () => {
    refusals = Infinity;
    refusal = PAUSED;
    expect(await run()).toBe("failed");
    expect(spawns()).toBe(1);
    expect(failReason()).toBe(`Implement: spawn failed: ${PAUSED}`);
  });

  test("it does not route on the handoff an earlier hand left on the task", async () => {
    refusals = Infinity;
    task = { short_id: "ct-9", status: "in_review", execution_status: "done" };
    spawnShedWaits.ms = [];
    expect(await run({ taskId: "ct-9" })).toBe("failed");
    expect(calls.some((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === "verify")).toBe(false);
    expect(failReason()).toBe(`Implement: spawn failed: ${SHED}`);
  });
});
