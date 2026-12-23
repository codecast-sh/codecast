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
import { runWorkflow, type RunOptions } from "./zzrunner.js";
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
  let oldServer: boolean;
  let inboxFails: (n: number) => boolean;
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
    inboxFails = () => false;
    oldServer = false;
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
      // One from before stops were recorded refuses an argument it does not know.
      if (oldServer && route === "/cli/sessions/kill" && "run_id" in body) return new Response(JSON.stringify({ error: "ArgumentValidationError" }), { status: 500 });
      if (route === "/cli/spawn") return reply({ conversation_id: "conv_new", short_id: "jx7new" });
      if (route === "/cli/inbox") {
        const id = body.session_ids[0];
        if (id === "conv_new") return reply({ sessions: [{ id, message_count: 5, work_state: "done", is_live: true, agent_status: "idle" }] });
        reads++;
        if (inboxFails(reads)) return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
        const passed = minutesAt(reads) * MIN;
        if (passed) { setSystemTime(new Date(Date.now() + passed)); shift += passed; }
        return reply({ sessions: [{ id, message_count: 25, ...(oldServer ? {} : { stopped: null }), ...rowAt(reads) }] });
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


  const task = (t:any) => { const f = globalThis.fetch; globalThis.fetch = (async (u:any,i:any) => { if (String(u).endsWith("/cli/work/get")) return new Response(JSON.stringify(t)); if (String(u).endsWith("/cli/work/update")) { calls.push({route:"/cli/work/update",body:JSON.parse(i.body)}); if (JSON.parse(i.body).status) t.status=JSON.parse(i.body).status; return new Response("{}"); } return f(u,i); }) as any; };
  const say = (n:string, out:any) => process.stderr.write(`PROBE ${n}: ${JSON.stringify({out, spawns:spawns(), wakes:wakes().length, kills:kills().length, reopened:calls.some(c=>c.route==="/cli/work/update"), why:failReason()})}\n`);
  const rev = parseWorkflowSource(`digraph r {
      start [shape=Mdiamond]
      drive [backend=session, agent=claude, reviewer=true, prompt="review"]
      merged [shape=Msquare]
      start -> drive -> merged
  }`);
  const gone = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", gone_at: Date.now() }) };
  test("A handed off, dead at resume", async () => {
    minutesAt = () => 2; rowAt = gone;
    task({ short_id:"ct-9", status:"in_review", execution_status:"done" });
    const g = parseWorkflowSource(`digraph r {
      start [shape=Mdiamond]
      drive [backend=session, agent=claude, prompt="build"]
      merged [shape=Msquare]
      start -> drive
      drive -> merged [condition="handoff = done"]
    }`);
    runStatus = () => reads > 60 || spawns() ? "failed" : "running";
    const out = await Promise.race([run(g).catch(e=>String(e)), new Promise(r=>setTimeout(()=>r("still waiting"),5000))]);
    say("A", out);
  }, 30000);
  test("B verdict recorded, dead at resume", async () => {
    minutesAt = () => 2; rowAt = gone;
    task({ short_id:"ct-9", status:"in_progress", review_verdict:{ at: Date.now()+1000, verdict:"approve", by_conversation_id:"conv_hand" } });
    say("B", await run(rev));
  }, 30000);
  test("C verdict recorded, dies in the wait, does not come back", async () => {
    minutesAt = (n) => n > 3 ? 10 : 0; rowAt = (n) => n < 3 ? working : gone();
    task({ short_id:"ct-9", status:"in_progress", review_verdict:{ at: Date.now()+1000, verdict:"approve", by_conversation_id:"conv_hand" } });
    say("C", await run(rev));
  }, 30000);
  test("D already proven gone, machine offline at resume", async () => {
    minutesAt = () => 2;
    rowAt = () => ({ ...dead, is_killed: true, stopped: stop({ at: 1, run_id: "run-1", gone_at: kills().length ? null : 2, machine_away: !!kills().length }) });
    say("D", await run());
  }, 30000);
});
