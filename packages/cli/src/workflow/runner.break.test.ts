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
  let inboxFails: (n: number) => boolean;
  let newRow: Record<string, unknown> | null;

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
    inboxFails = () => false; newRow = null;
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
        if (inboxFails(reads)) return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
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


  const kinds = () => calls.map((c) => c.route + ":" + (c.body.session ?? c.body.to ?? "")).filter((r) => /spawn|kill/.test(r));
  // each test states the promised behaviour; red = broken
  test("A resume, one failed first read: no second driver beside a living one", async () => {
    inboxFails = (n) => n === 1;
    rowAt = () => working;
    await run();
    expect([spawns(), kills().length]).toEqual([0, 0]);
  }, 30000);
  test("B resume, a failed read during the proof is no proof", async () => {
    minutesAt = () => 2;
    let k = 0;
    inboxFails = () => kills().length > 0 && k++ === 0;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
    await run();
    expect(spawns()).toBe(0);
  }, 30000);
  test("B2 resume, the re-read after the revive grace fails", async () => {
    minutesAt = () => 2;
    inboxFails = (n) => n === 12;
    rowAt = () => dead;
    await run();
    expect([spawns(), kills().length > 0, reads]).toEqual([0, true, reads]);
  }, 30000);
  test("C machine online and refusing the kill, offline only at the last read", async () => {
    minutesAt = () => 2;
    let after = 0;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", machine_away: ++after >= 10 }) };
    await run();
    expect(spawns()).toBe(0);
  }, 30000);
  test("C2 machine heard from never (daemon dead, agent alive in its pane)", async () => {
    minutesAt = () => 2;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", machine_away: true }) };
    await run();
    expect(spawns()).toBe(0);
  }, 30000);
  const fan = (join: string) => parseWorkflowSource(`digraph f {
    start [shape=Mdiamond]
    both [shape=component]
    drive [backend=session, agent=claude, prompt="land it", max_visits=3]
    other [shape=parallelogram, script="true"]
    joined [shape=tripleoctagon]
    done [shape=Msquare]
    start -> both
    both -> drive
    both -> other
    drive -> joined
    other -> joined
    ${join}
  }`);
  const fanRun = (g: any) => run(g, { resumed: { node_id: "both", hands: { drive: "conv_hand" }, finished: [] } });
  test("D fan-out: a branch somebody stopped is not started again", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    await fanRun(fan('joined -> both [condition="outcome = failure"]\n joined -> done [condition="outcome = success"]'));
    expect(spawns()).toBe(0);
  }, 30000);
  test("E fan-out: an unproven branch gets no second", async () => {
    minutesAt = () => 2;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
    await fanRun(fan('joined -> both [condition="outcome = failure"]\n joined -> done [condition="outcome = success"]'));
    expect(spawns()).toBe(0);
  }, 30000);
  test("F live hand parked on auth: failure edge starts work with no proof", async () => {
    rowAt = (n) => n < 3 ? working : { ...working, work_state: "needs_input", agent_status: "idle", blocked_on: "auth" };
    await run();
    expect([reached("settle"), kills().length]).toEqual([false, 0]);
  }, 30000);
  test("G down with saved idle status is woken", async () => {
    minutesAt = (n) => n > 3 && n < 60 ? 10 : 0;
    rowAt = (n) => n < 3 ? working : n < 60 ? { ...dead, agent_status: "idle" } : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 60 ? none : merged;
    await run();
    expect(wakes().length).toBe(1);
  }, 30000);
  test("H one failed pin read on a finished then stopped driver", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    let k = 0; const f = globalThis.fetch;
    pinAt = () => merged;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("state/get") && k++ === 0 ? new Response("{}", { status: 503 }) : f(u, i)) as any;
    const o = await run(); expect([o, failReason()]).toEqual(["completed", ""]);
  }, 30000);
  const present = parseWorkflowSource(`digraph p {
    start [shape=Mdiamond]
    present [backend=session, agent=claude, prompt="present"]
    check [shape=parallelogram, script="false"]
    decide [shape=hexagon, asker=present, prompt="ok?"]
    done [shape=Msquare]
    start -> present
    present -> check
    check -> present [condition="check.visits < 2"]
    check -> decide [condition="outcome = success"]
    decide -> done [label="[Y] Yes"]
  }`);
  const presentRun = async (after: (killed: boolean) => any) => {
    const f = globalThis.fetch; let t = 0;
    globalThis.fetch = (async (u: any, i: any) => {
      const b = JSON.parse(i?.body || "{}");
      if (reached("check") && spawns() === 1) {
        if (String(u).endsWith("/cli/inbox")) { calls.push({ route: "/cli/inbox", body: b }); t += 3 * MIN; setSystemTime(new Date(realNow() + t)); return new Response(JSON.stringify({ sessions: [{ id: "conv_new", message_count: 9, ...after(calls.some((c) => c.route.endsWith("/kill"))) }] })); }
      }
      return f(u, i);
    }) as any;
    const realNow = (() => { const b = Date.now(); const p0 = process.hrtime.bigint(); return () => b + Number((process.hrtime.bigint() - p0) / 1000000n); })();
    await run(present, { resumed: undefined, presenterGraceMs: 10 * MIN });
    return { trail: calls.map((c) => c.route.split("/").pop() + ":" + (c.body.session ?? c.body.to ?? "")).filter((r) => /^(spawn|kill|send)/.test(r)) };
  };
  test("I presenter not back, kill unproven", async () => {
    const r = await presentRun((k) => k ? { ...dead, stopped: stop({ run_id: "run-1" }) } : dead);
    expect(r.trail).toEqual(["spawn:", "send:conv_new", "kill:conv_new"]);
  }, 30000);
  test("J presenter a person stopped", async () => {
    const r = await presentRun(() => ({ ...dead, is_killed: true, stopped: stop({ by: "Ashot" }) }));
    expect(r.trail).toEqual(["spawn:"]);
  }, 30000);
  test("P reviewer killed by a person, a sibling's verdict on the task", async () => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("/cli/work/get") ? new Response(JSON.stringify({ short_id: "ct-9", status: "in_progress", review_verdict: { at: Date.now() + 1000, verdict: "ship" } })) : f(u, i)) as any;
    rowAt = (n) => n < 3 ? working : { ...dead, is_killed: true, stopped: stop({ by: "Ashot" }) };
    const g = parseWorkflowSource(`digraph r { start [shape=Mdiamond]
      drive [backend=session, agent=claude, reviewer=true, prompt="review"]
      merged [shape=Msquare]
      start -> drive
      drive -> merged }`);
    expect(await run(g)).toBe("failed");
  }, 30000);
  test("Q never seen live, died, saved idle status, nothing pinned: passes?", async () => {
    minutesAt = () => 1;
    rowAt = () => ({ ...dead, agent_status: "idle", message_count: 4 });
    const f = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("/cli/spawn") ? new Response(JSON.stringify({ conversation_id: "conv_hand", short_id: "jx7hand" })) : f(u, i)) as any;
    await run(flow(), { resumed: undefined });
    expect([failReason(), calls.filter((c) => c.body.node_id === "drive").map((c) => c.body.node_status)]).toEqual(["", ["running", "running", "failed"]]);
  }, 30000);
});
