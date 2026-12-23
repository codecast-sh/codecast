// ct-117025: a landing's driver was SIGKILLed with every other agent on its Mac while its runner was down (22:40Z,
// 2026-12-22). Its row read done, because its lead had been told it ended, so the resumed runner took it for finished:
// the station passed with no outcome and no reason, and the run ended "Not merged". The run then started a second driver
// while the first one's kill had expired unrun, so nothing had shown the first was gone.
import { describe, test, expect, beforeEach, afterEach, setSystemTime, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import nodeOs from "node:os";
import { parseWorkflowSource } from "./parser.js";
import { checkpointPath } from "./runResume.js";
import { lineRunDir, runSlug, runWorkflow, type RunOptions } from "./runner.js";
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
  let firstSpawnIsDriver: boolean;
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
    execFileSync("git", ["init", "-q", tmpDir]);
    calls = [];
    reads = 0;
    firstSpawnIsDriver = false;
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
      if (route === "/cli/spawn" && firstSpawnIsDriver && spawns() === 1) return reply({ conversation_id: "conv_hand", short_id: "jx7hand" });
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

  test("a driver whose process died with nothing pinned is woken, and when it cannot come back its station fails with why", async () => {
    minutesAt = (n) => n <= 3 ? 0 : kills().length ? 2 : 10;
    let sinceKill = 0;
    rowAt = (n) => n < 3 ? working : !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", gone_at: ++sinceKill > 4 ? Date.now() : null }) };
    expect(await run()).toBe("failed");
    expect(wakes().length).toBe(1);
    expect(reached("settle")).toBe(true);
    expect(sinceKill).toBe(5); // not before its machine said the process is gone
    expect(failReason()).toContain("died before it pinned an outcome and did not come back when woken");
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

  // A read that failed says nothing about the driver: it is neither gone nor stopped.
  test("a failed read of the driver a resumed run left is read again, never taken for its death", async () => {
    inboxFails = (n) => n === 1;
    rowAt = (n) => n < 6 ? working : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 6 ? none : merged;
    expect(await run()).toBe("completed");
    expect([spawns(), kills().length]).toEqual([0, 0]);
  }, 30000);

  test("a failed read while the proof is awaited, or after the revive grace, proves nothing", async () => {
    minutesAt = () => 2;
    for (const fails of [() => kills().length === 1, (n: number) => n === 12]) {
      let once = 0;
      reads = 0;
      calls = [];
      inboxFails = (n) => fails(n) && once++ === 0;
      rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
      expect(await run()).toBe("failed");
      expect([once > 0, spawns()]).toEqual([true, 0]);
    }
  }, 30000);

  test("an offline machine is no proof, at the last read or at every one, unless somebody stopped the driver themselves", async () => {
    minutesAt = () => 2;
    for (const offlineFrom of [10, 1]) {
      let after = 0;
      reads = 0;
      calls = [];
      rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1", machine_away: ++after >= offlineFrom }) };
      expect(await run()).toBe("failed");
      expect([spawns(), failReason().includes("its machine is offline")]).toEqual([0, offlineFrom === 1]);
    }
    const at = Date.now();
    rowAt = () => ({ ...dead, stopped: stop({ at, by: "Ashot", machine_away: true }) });
    expect(await run(flow(), { resumed: { node_id: "drive", hands: { drive: "conv_hand" }, since: at + 1 } })).toBe("completed");
    expect(spawns()).toBe(1);
  }, 30000);

  test("a driver stopped on an error is shown gone before the failure edge is taken", async () => {
    minutesAt = (n) => n > 3 ? 2 : 0;
    const signedOut = { ...working, work_state: "needs_input", agent_status: "idle", blocked_on: "auth" };
    rowAt = (n) => n < 3 ? working : !kills().length ? signedOut : { ...signedOut, stopped: stop({ run_id: "run-1" }) };
    expect(await run()).toBe("failed");
    expect([reached("settle"), kills().length > 0]).toEqual([false, true]);
    reads = 0;
    calls = [];
    rowAt = (n) => n < 3 ? working : !kills().length ? signedOut : { ...dead, stopped: stop({ run_id: "run-1", gone_at: Date.now() }) };
    await run();
    expect([reached("settle"), failReason().includes("auth error")]).toEqual([true, true]);
  }, 30000);

  test("a driver that died with an idle status saved is woken like any other", async () => {
    minutesAt = (n) => n > 3 && !wakes().length ? 10 : 0;
    rowAt = (n) => n < 3 ? working : !wakes().length ? { ...dead, agent_status: "idle" } : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = () => wakes().length ? merged : none;
    expect(await run()).toBe("completed");
    expect(wakes().length).toBe(1);
  }, 30000);

  test("a driver that died before it was ever read live has not finished, whatever status it saved", async () => {
    minutesAt = () => 1;
    rowAt = () => !kills().length ? { ...dead, agent_status: "idle", message_count: 4 } : { ...dead, stopped: stop({ run_id: "run-1", gone_at: Date.now() }) };
    const f = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("/cli/spawn") ? new Response(JSON.stringify({ conversation_id: "conv_hand", short_id: "jx7hand" })) : f(u, i)) as typeof fetch;
    await run(flow(), { resumed: undefined });
    expect([wakes().length, reached("settle"), reached("merged")]).toEqual([1, true, false]);
    expect(failReason()).toContain("did not come back when woken");
  }, 30000);

  test("one failed read of the pin does not turn a finished driver into a stopped one", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    pinAt = () => merged;
    const f = globalThis.fetch;
    let failed = 0;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("state/get") && failed++ === 0 ? new Response("{}", { status: 503 }) : f(u, i)) as typeof fetch;
    expect([await run(), failReason()]).toEqual(["completed", ""]);
  }, 30000);

  test("a stopped reviewer passes on its own verdict only, not on another reviewer's", async () => {
    const g = parseWorkflowSource(`digraph r {
      start [shape=Mdiamond]
      drive [backend=session, agent=claude, reviewer=true, prompt="review"]
      merged [shape=Msquare]
      start -> drive -> merged
    }`);
    const f = globalThis.fetch;
    rowAt = (n) => n < 3 ? working : { ...dead, is_killed: true, stopped: stop({ by: "Ashot" }) };
    for (const [by, ends] of [["conv_other", "failed"], ["conv_hand", "completed"]] as const) {
      reads = 0;
      globalThis.fetch = (async (u: any, i: any) => String(u).endsWith("/cli/work/get") ? new Response(JSON.stringify({ short_id: "ct-9", status: "in_progress", review_verdict: { at: Date.now() + 1000, verdict: "approve", by_conversation_id: by } })) : f(u, i)) as typeof fetch;
      expect(await run(g)).toBe(ends);
    }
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

  test("a fan-out's branch somebody stopped, or that is not shown gone, is not started again past the fan-in", async () => {
    const again = 'joined -> both [condition="outcome = failure"]\n joined -> done [condition="outcome = success"]';
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    expect(await fanRun(fan(again))).toBe("failed");
    expect([spawns(), failReason().includes("stopped by Ashot")]).toEqual([0, true]);
    calls = [];
    reads = 0;
    minutesAt = () => 2;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
    expect(await fanRun(fan(again))).toBe("failed");
    expect([spawns(), failReason().includes("not confirmed")]).toEqual([0, true]);
  }, 30000);

  test("a fan-in reads who stopped its branch", async () => {
    rowAt = (n) => n < 3 ? working : { ...dead, stopped: stop({ by: "Ashot" }) };
    expect(await fanRun(fan('joined -> done [condition="drive.stopped_by = Ashot"]'))).toBe("completed");
    expect(spawns()).toBe(0);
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
        if (String(u).endsWith("/cli/sessions/state/get")) return new Response(JSON.stringify(none));
        if (String(u).endsWith("/cli/inbox")) { calls.push({ route: "/cli/inbox", body: b }); t += 3 * MIN; setSystemTime(new Date(realNow() + t)); return new Response(JSON.stringify({ sessions: [{ id: "conv_new", message_count: 9, stopped: null, ...after(calls.some((c) => c.route.endsWith("/kill"))) }] })); }
      }
      return f(u, i);
    }) as any;
    const realNow = (() => { const b = Date.now(); const p0 = process.hrtime.bigint(); return () => b + Number((process.hrtime.bigint() - p0) / 1000000n); })();
    await run(present, { resumed: undefined, presenterGraceMs: 10 * MIN });
    return { trail: calls.map((c) => c.route.split("/").pop() + ":" + (c.body.session ?? c.body.to ?? "")).filter((r) => /^(spawn|kill|send)/.test(r)) };
  };

  test("a presenter not shown gone gets no second beside it, and a closed one with a cleared pin is replaced after proof", async () => {
    const unproven = await presentRun((k) => k ? { ...dead, stopped: stop({ run_id: "run-1" }) } : dead);
    expect(unproven.trail.filter((r) => r.startsWith("spawn"))).toHaveLength(1);
    expect(unproven.trail).toContain("kill:conv_new");
    calls = [];
    const stopped = await presentRun(() => ({ ...dead, is_killed: true, stopped: stop({ by: "Ashot", gone_at: 1 }) }));
    expect(stopped.trail).toEqual(["spawn:", "spawn:"]);
  }, 30000);

  const again = 'joined -> both [condition="outcome = failure"]\n joined -> done [condition="outcome = success"]';
  const signedOut = { ...working, work_state: "needs_input", agent_status: "idle", blocked_on: "auth" };

  test("a person who stops the driver while its proof is awaited gets no replacement", async () => {
    const got: unknown[] = [];
    for (const how of [{ gone_at: 1 }, { machine_away: true }]) {
      reads = 0; calls = [];
      minutesAt = (n) => n > 3 ? 2 : 0;
      let after = 0;
      rowAt = (n) => n < 3 ? working : !kills().length ? signedOut : { ...dead, stopped: ++after < 3 ? stop({ run_id: "run-1", machine_away: !!(how as any).machine_away }) : stop({ by: "Ashot", ...how }) };
      await run();
      got.push([Object.keys(how)[0], reached("settle")]);
    }
    expect(got).toEqual([["gone_at", false], ["machine_away", false]]);
  }, 30000);

  test("the same on a resumed run", async () => {
    minutesAt = () => 2;
    let after = 0;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: ++after < 3 ? stop({ run_id: "run-1" }) : stop({ by: "Ashot", gone_at: 1 }) };
    await run();
    expect(spawns()).toBe(0);
  }, 30000);

  for (const prior of ["gone", "unconfirmed", "answered"]) {
    test(`first driver through restart when ${prior}`, async () => {
      firstSpawnIsDriver = true;
      minutesAt = () => 3;
      rowAt = () => prior === "answered" ? { ...dead, thread_state_status: "done" }
        : { ...dead, stopped: stop({ run_id: "run-1", machine_away: true }) };
      pinAt = () => prior === "answered" ? merged : none;
      const first = await run(flow(), { resumed: undefined });
      expect(spawns()).toBe(1);
      expect(first).toBe(prior === "answered" ? "completed" : "failed");
      if (prior !== "answered") {
        expect(failReason()).toContain("not confirmed");
        if (prior === "gone") rowAt = () => ({ ...dead, stopped: stop({ run_id: "run-1", gone_at: 2 }) });
        await run(flow(), { resumed: undefined, resume: { status: "running", current_node_id: "start", visits_reset_at: Date.now() + 1 } });
      }
      expect(spawns()).toBe(prior === "gone" ? 2 : 1);
    });
  }

  for (const pathToDriver of ["row", "checkpoint", "earlier", "earlier row", "parallel", "earlier parallel", "earlier parallel row", "subject fallback"]) {
    for (const prior of ["gone", "unconfirmed", "answered"]) {
      test(`driver proof via ${pathToDriver} when ${prior}`, async () => {
        const parallel = pathToDriver.includes("parallel");
        const earlier = pathToDriver.startsWith("earlier");
        const fallback = pathToDriver === "subject fallback";
        const g = parallel ? fan(again) : flow();
        if (fallback) {
          g.nodes.get("drive")!.backend = "subject";
          execFileSync("git", ["init", "-q", path.join(tmpDir, ".codecast/worktrees/probe")]);
        }
        const station = parallel ? "both" : "drive";
        const file = checkpointPath(lineRunDir(tmpDir, runSlug(g, { task_id: "ct-9" }, "run")), "run-1");
        if (!pathToDriver.endsWith("row")) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify({ run_id: "run-1", node_id: station, started: true, at: 1, completed: [], visit_counts: {}, node_outcomes: {},
            context: { "drive.conversation_id": "conv_hand", ...(fallback ? { worktree: "probe" } : {}) } }));
        }
        const resume = { status: "running", current_node_id: earlier ? "start" : station, visits_reset_at: Date.now(),
          node_statuses: pathToDriver.endsWith("row") ? [{ node_id: "drive", status: "failed", session_id: "jx7hand" }] : [] };
        minutesAt = () => 3;
        rowAt = () => prior === "answered" && !earlier && !parallel
          ? { ...dead, thread_state_status: "done" }
          : { ...dead, stopped: stop({ at: 1, run_id: "run-1", gone_at: prior === "unconfirmed" ? null : 2, machine_away: prior === "unconfirmed" }) };
        pinAt = () => prior === "answered" ? merged : none;
        const attempt = () => run(g, { resumed: undefined, resume: { ...resume, visits_reset_at: Date.now() + 1 } });
        await attempt();
        expect(reads).toBeGreaterThan(0);
        if (prior === "unconfirmed") {
          expect(failReason()).toContain("not confirmed");
          expect(spawns()).toBe(0);
          calls = []; reads = 0;
          await attempt();
          expect(spawns()).toBe(0);
          expect(reads).toBeGreaterThan(0);
          expect(failReason()).toContain("not confirmed");
        } else {
          expect(spawns()).toBe(prior === "answered" && !earlier && !parallel ? 0 : 1);
        }
      }, 15000);
    }
  }

  test("a new fan-out attempt waits for proof the previous driver is gone even without a checkpoint", async () => {
    minutesAt = () => 3;
    rowAt = () => ({ ...working, stopped: stop({ at: 1, run_id: "run-1", machine_away: true }) });
    const resume = { status: "running", current_node_id: "both", visits_reset_at: Date.now(), node_statuses: [
      { node_id: "drive", status: "failed", session_id: "jx7hand" },
    ] };
    expect(await run(fan(again), { resumed: undefined, resume })).toBe("failed");
    expect(failReason()).toContain("not confirmed");
    expect(spawns()).toBe(0);
    expect(reads).toBeGreaterThan(0);
  }, 30000);

  test("a fan-out ended by an unproven branch can be resumed once that session is gone", async () => {
    const g = () => { const x = fan(again); x.nodes.get("other")!.script = "sleep 1"; return x; };
    minutesAt = (n) => n < 60 ? 2 : 0;
    rowAt = () => !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) };
    expect(await fanRun(g())).toBe("failed");
    expect(failReason()).toContain("not confirmed");
    calls = []; reads = 0;
    minutesAt = () => 0;
    rowAt = () => ({ ...dead, stopped: stop({ at: 1, run_id: "run-1", gone_at: 2 }) });
    const at = Date.now() + 1000;
    const out = await run(g(), { resumed: undefined, resume: { status: "running", current_node_id: "both", visits_reset_at: at, node_statuses: [{ node_id: "drive", status: "failed", session_id: "jx7hand" }] } });
    expect(reads).toBeGreaterThan(0);
    expect([out, spawns(), failReason()]).toEqual(["completed", 1, ""]);
  }, 30000);

  test("a hand given up whose machine keeps its process: the run ends in 20 minutes or so", async () => {
    minutesAt = (n) => n > 3 ? 10 : 0;
    const t0 = Date.now(); let killedAt = 0;
    rowAt = (n) => { if (kills().length && !killedAt) killedAt = Date.now(); return n < 3 ? working : !kills().length ? dead : { ...dead, stopped: stop({ run_id: "run-1" }) }; };
    await run();
    expect(Math.round((Date.now() - killedAt) / MIN)).toBeLessThan(60);
  }, 30000);

  // The CLI and the server update at different times.
  test("on a server that keeps no stops, a driver is still stopped before another starts, and a dead one is not woken", async () => {
    oldServer = true;
    minutesAt = () => 2;
    rowAt = () => dead;
    expect(await run()).toBe("completed");
    expect([spawns(), kills().length]).toEqual([1, 1]);
    calls = [];
    reads = 0;
    minutesAt = (n) => n > 3 && n < 40 ? 5 : 0;
    rowAt = (n) => n < 3 ? working : n < 40 ? dead : { ...working, work_state: "done", agent_status: "idle" };
    pinAt = (n) => n < 40 ? none : merged;
    expect(await run()).toBe("completed");
    expect([wakes().length, kills().length]).toEqual([0, 0]);
  }, 30000);

  // Its row shows only the pin: a verdict and a handoff are on the task.
  const withTask = (task: Record<string, unknown>) => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => {
      if (!String(u).endsWith("/cli/work/get")) return f(u, i);
      calls.push({ route: "/cli/work/get", body: JSON.parse(i.body) });
      return new Response(JSON.stringify({ short_id: "ct-9", ...task }));
    }) as typeof fetch;
  };
  const reviewed = { status: "in_progress", review_verdict: { at: Date.now() + 1000, verdict: "approve", by_conversation_id: "conv_hand" } };
  const reviewer = () => parseWorkflowSource(`digraph r {
    start [shape=Mdiamond]
    drive [backend=session, agent=claude, reviewer=true, prompt="review"]
    merged [shape=Msquare]
    start -> drive -> merged
  }`);

  test("a hand that handed off and then died has answered: a resumed run starts no second one and keeps the handoff", async () => {
    withTask({ status: "in_review", execution_status: "done" });
    minutesAt = () => 2;
    rowAt = () => dead;
    const g = parseWorkflowSource(`digraph b {
      start [shape=Mdiamond]
      drive [backend=session, agent=claude, prompt="build"]
      merged [shape=Msquare]
      start -> drive
      drive -> merged [condition="handoff = done"]
    }`);
    await run(g);
    expect([spawns(), kills().length, calls.some((c) => c.route === "/cli/work/update" && c.body.status === "in_progress")]).toEqual([0, 0, false]);
    expect(calls.some((c) => c.body.node_id === "drive" && c.body.node_status === "completed")).toBe(true);
  }, 30000);

  test("a reviewer that recorded its verdict and then died has answered, on a resume and in the live wait", async () => {
    withTask(reviewed);
    minutesAt = (n) => n > 3 ? 2 : 0;
    const resume = { status: "running", current_node_id: "drive", node_statuses: [{ node_id: "drive", status: "running", session_id: "conv_hand", started_at: reviewed.review_verdict.at - MIN }] };
    for (const row of [() => dead, (n: number) => n < 3 ? working : dead]) {
      reads = 0;
      calls = [];
      rowAt = row;
      expect(await run(reviewer(), { resumed: undefined, resume })).toBe("completed");
      expect([spawns(), kills().length, wakes().length]).toEqual([0, 0, 0]);
    }
  }, 30000);

  test("a session its machine already reported gone needs no second word, though that machine is offline since", async () => {
    minutesAt = () => 2;
    rowAt = () => ({ ...dead, stopped: kills().length ? stop({ at: 1, run_id: "run-1", machine_away: true }) : stop({ at: 1, run_id: "run-1", gone_at: 2 }) });
    expect(await run()).toBe("completed");
    expect([spawns(), kills().length]).toEqual([1, 0]);
  }, 30000);
});
