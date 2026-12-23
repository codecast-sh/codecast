import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { CLAIM_CLOCK_SLACK_MS, checkpointPath, claimRun, clearWayForAttempt, closeDeadRunPanes, currentRunnerPid, DEAD_RUN_PANE_IDLE_S, deadRunPanes, isMidRun, leftoverClaim, liveRunnerPid, PANE_CLAIM_GRACE_S, paneReplaceable, readCheckpoint, restartsForNewerFlow, resumePoint, runAttempt, runnerClaim, runnerPidFile, stopRunner, type ResumeRow } from "./runResume.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { lineRunDir } from "./runner.js";
import { deviceId } from "../remote/device.js";

// A runner that dies is a runner whose next request never comes back: the
// first run is left hanging on a fetch that never resolves, and a second
// runner resumes the row the first left behind.

const graph = () => parseWorkflowSource(`digraph line {
  start [shape=Mdiamond]
  ground [label="Ground", backend=session, agent=claude, prompt="ground it"]
  build [label="Build", backend=session, agent=claude, prompt="build it"]
  present [label="Present", shape=parallelogram, script="true"]
  decide [label="Decide", shape=hexagon, asker=present]
  ship [label="Ship", shape=parallelogram, script="mkdir -p $run_dir && echo shipped >> $run_dir/ship.log"]
  reopen [shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> ground -> build -> present -> decide
  decide -> ship [label="[S] Ship"]
  decide -> reopen [label="[R] Revise"]
  reopen -> build
  ship -> exit
}`);

describe("workflow/runResume (a run outlives its runner)", () => {
  let tmpDir: string;
  let stateDir: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let origDir: string | undefined;
  let calls: Array<{ route: string; body: any }>;
  let hangOn: string | null;
  let hangHand: string;
  let gateAnswer: string | null;
  let handRow: (id: string) => any;
  let spawned: number;
  let runId: string;
  let task: () => Record<string, unknown>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-resume-test-"));
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-resume-state-"));
    origDir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = stateDir;
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    hangOn = null;
    hangHand = "conv_build_2";
    gateAnswer = null;
    spawned = 0;
    task = () => ({ ok: true });
    runId = `run-resume-${Math.random().toString(36).slice(2, 10)}`;
    handRow = (id) => ({ id, work_state: "done", is_live: false });
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (hangOn && route === hangOn && (route !== "/cli/inbox" || body.session_ids?.[0] === hangHand)) return new Promise<Response>(() => {});
      if (route === "/cli/spawn") {
        spawned++;
        const node = String(body.title).toLowerCase();
        return reply({ conversation_id: `conv_${node}_${spawned}`, short_id: `jx${node}${spawned}` });
      }
      if (route === "/cli/inbox") return reply({ sessions: [handRow(body.session_ids[0])] });
      if (route === "/cli/work/get") return reply(task());
      if (route === "/cli/sessions/state/get") return reply({ state: "done", status: "done" });
      if (route === "/cli/workflow-runs/poll-gate") return reply(gateAnswer ? { status: "running", gate_response: gateAnswer } : { status: "paused", gate_response: null });
      return reply({ ok: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
    if (origDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = origDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(lineRunDir(tmpDir, `line-${runId}`), { recursive: true, force: true });
  });

  const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
    cwd: tmpDir, runId, runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra,
  });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(ok()).toBe(true);
  };
  const progress = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress");
  const row = (over: Partial<ResumeRow>): ResumeRow => ({
    status: "running",
    node_statuses: [
      { node_id: "start", status: "completed", outcome: "success", completed_at: 1 },
      { node_id: "ground", status: "completed", outcome: "success", session_id: "jxground1", completed_at: 2 },
      { node_id: "build", status: "completed", outcome: "success", session_id: "jxbuild2", completed_at: 3 },
    ],
    ...over,
  });

  // Every hand of a run is placed on the machine running it. A shared hand
  // placed by its path alone landed on another host with the same checkout
  // path and could not read the run's branch (acme-line-1 and -3, 2026-10-23).
  test("every station hand is placed on the runner's own machine, isolated or not", async () => {
    hangOn = "/cli/workflow-runs/gate";
    void runWorkflow(graph(), options());
    await until(() => calls.some((c) => c.route === "/cli/workflow-runs/gate"));
    hangOn = null;
    const spawns = calls.filter((c) => c.route === "/cli/spawn");
    expect(spawns.length).toBeGreaterThan(0);
    for (const c of spawns) expect(c.body.device).toBe(deviceId());
  });

  test("a run killed at the decide gate with its gate answered resumes at ship", async () => {
    // The runner dies asking the gate.
    hangOn = "/cli/workflow-runs/gate";
    void runWorkflow(graph(), options());
    await until(() => calls.some((c) => c.route === "/cli/workflow-runs/gate"));
    // The runner is gone; the person answered Ship on the card meanwhile.
    calls.length = 0;
    hangOn = null;
    const runDir = lineRunDir(tmpDir, `line-${runId}`);
    expect(readCheckpoint(runDir, runId)?.node_id).toBe("decide");

    const outcome = await runWorkflow(graph(), options({ resume: row({ current_node_id: "decide", gate_node_id: "decide", gate_response: "S" }) }));
    expect(outcome).toBe("completed");
    // Nothing done before the gate is done again, and the gate is not asked again.
    expect(calls.some((c) => c.route === "/cli/spawn")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/workflow-runs/gate")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/workflow-runs/poll-gate")).toBe(false);
    const decide = progress().find((c) => c.body.node_id === "decide" && c.body.node_status === "completed");
    expect(decide?.body.outcome).toBe("s");
    expect(progress().some((c) => c.body.node_id === "ship" && c.body.node_status === "completed")).toBe(true);
    expect(progress().at(-1)?.body.run_status).toBe("completed");
    expect(fs.readFileSync(path.join(runDir, "ship.log"), "utf-8").trim()).toBe("shipped");
    // The resumed runner names its machine, so a later death resumes it there too.
    expect(progress().some((c) => typeof c.body.runner_device === "string" && c.body.runner_device.length > 0)).toBe(true);
  }, 30000);

  test("a run killed at a gate still open waits on that gate without asking it twice", async () => {
    gateAnswer = "S";
    const outcome = await runWorkflow(graph(), options({ resume: row({ status: "paused", current_node_id: "decide", gate_node_id: "decide", gate_decision_id: "sd_1" }) }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/workflow-runs/gate")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/workflow-runs/poll-gate")).toBe(true);
  }, 30000);

  test("a trial run killed at its waiting card waits on that card without asking again (no decision id; gate_card)", async () => {
    gateAnswer = "S";
    const outcome = await runWorkflow(graph(), options({ resume: row({ status: "paused", current_node_id: "decide", gate_node_id: "decide", gate_card: "tc-41" }) }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/workflow-runs/gate")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/workflow-runs/poll-gate")).toBe(true);
  }, 30000);

  test("a gate answered after the graph's files changed continues in a fresh runner, reporting nothing past the gate first", async () => {
    const prompt = path.join(tmpDir, "build.md");
    fs.writeFileSync(prompt, "build it");
    const g = graph();
    g.sources = [prompt];
    let handedOff = false;
    const continueFresh = () => { handedOff = true; return new Promise<void>(() => {}); };
    void runWorkflow(g, options({ continueFresh, resume: row({ status: "paused", current_node_id: "decide", gate_node_id: "decide", gate_card: "tc-41" }) }));
    await until(() => calls.some((c) => c.route === "/cli/workflow-runs/poll-gate"));
    fs.writeFileSync(prompt, "build it, the new way");
    fs.utimesSync(prompt, new Date(), new Date(Date.now() + 5000));
    gateAnswer = "S";
    await until(() => handedOff);
    expect(progress().some((c) => c.body.node_id === "decide" && c.body.node_status === "completed")).toBe(false);
  }, 30000);

  // ct-61929 (Oct 30): a runner loaded before the Wallet station existed kept its graph through four re-pins,
  // since a re-pin restarted only runners paused at a gate, and a wallet verdict went to a founder's card twice.
  test("a run re-pinned onto a newer flow version starts its next station in a fresh runner", async () => {
    let handedOff = false;
    const continueFresh = () => { handedOff = true; return new Promise<void>(() => {}); };
    const groundDone = () => progress().some((c) => c.body.node_id === "ground" && c.body.node_status === "completed");
    void runWorkflow(graph(), options({ continueFresh, loadedFlowVersions: "v1", pinnedFlowVersions: async () => (groundDone() ? "v2" : "v1") }));
    await until(() => handedOff);
    expect(progress().some((c) => c.body.node_id === "build")).toBe(false);
  }, 30000);

  test("a run still on the versions it loaded goes on in the same runner", async () => {
    gateAnswer = "S";
    let handedOff = false;
    const outcome = await runWorkflow(graph(), options({ continueFresh: async () => { handedOff = true; }, loadedFlowVersions: "v1", pinnedFlowVersions: async () => "v1" }));
    expect(outcome).toBe("completed");
    expect(handedOff).toBe(false);
  }, 30000);

  test("a gate answered with nothing changed goes on in the same runner", async () => {
    gateAnswer = "S";
    let handedOff = false;
    const outcome = await runWorkflow(graph(), options({ continueFresh: async () => { handedOff = true; }, resume: row({ status: "paused", current_node_id: "decide", gate_node_id: "decide", gate_card: "tc-41" }) }));
    expect(outcome).toBe("completed");
    expect(handedOff).toBe(false);
  }, 30000);

  // A run's line commands are the repo's profile as it is when a station runs, not as it was when the
  // run started: acme-shared's runs started before a7d2cb4090 kept evaluating in place, on scratch, for days.
  describe("a line profile changed while a run waits", () => {
    const evalGraph = () => parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      present [label="Present", shape=parallelogram, script="true"]
      decide [label="Decide", shape=hexagon, asker=present]
      eval [label="Eval", shape=parallelogram, script="bash -c $line.commands.eval"]
      exit [shape=Msquare]
      start -> present -> decide
      decide -> eval [label="[S] Ship"]
      eval -> exit
    }`);
    const profile = (cmd: string) => {
      fs.mkdirSync(path.join(tmpDir, ".codecast"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, ".codecast", "line.toml"), `[line.commands]\neval = ${JSON.stringify(`mkdir -p $run_dir && echo ${cmd} >> $run_dir/eval.log`)}\n`);
    };
    const evalLog = () => fs.readFileSync(path.join(lineRunDir(tmpDir, `line-${runId}`), "eval.log"), "utf-8").trim();
    const atGate = (over: Partial<ResumeRow> = {}) => ({ status: "paused" as const, current_node_id: "decide", gate_node_id: "decide", gate_card: "tc-41", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }], ...over });

    test("a run resumed by a fresh runner runs the profile's command as it is now", async () => {
      profile("old");
      hangOn = "/cli/workflow-runs/gate";
      void runWorkflow(evalGraph(), options());
      await until(() => calls.some((c) => c.route === "/cli/workflow-runs/gate"));
      hangOn = null;
      expect(readCheckpoint(lineRunDir(tmpDir, `line-${runId}`), runId)?.context["line.commands.eval"]).toContain("echo old");
      profile("new");
      const outcome = await runWorkflow(evalGraph(), options({ resume: atGate({ status: "running", gate_card: undefined, gate_response: "S" }) }));
      expect(outcome).toBe("completed");
      expect(evalLog()).toBe("new");
    }, 30000);

    test("a runner waiting at a gate when the profile changes runs the new command once answered", async () => {
      profile("old");
      const run = runWorkflow(evalGraph(), options({ resume: atGate() }));
      await until(() => calls.some((c) => c.route === "/cli/workflow-runs/poll-gate"));
      profile("new");
      gateAnswer = "S";
      expect(await run).toBe("completed");
      expect(evalLog()).toBe("new");
    }, 30000);

    test("a profile broken while the run waited fails the run the way a fresh start does", async () => {
      profile("old");
      const run = runWorkflow(evalGraph(), options({ resume: atGate() }));
      await until(() => calls.some((c) => c.route === "/cli/workflow-runs/poll-gate"));
      fs.writeFileSync(path.join(tmpDir, ".codecast", "line.toml"), "[line.commands\neval = ");
      gateAnswer = "S";
      expect(await run).toBe("failed");
      expect(progress().at(-1)?.body.fail_reason).toContain("the line profile could not be read");
      expect(fs.existsSync(path.join(lineRunDir(tmpDir, `line-${runId}`), "eval.log"))).toBe(false);
    }, 30000);
  });

  test("a gate picked up on a graph that grew a station before it makes that station first (ct-59267: proposal_words)", () => {
    const grown = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [label="Build", backend=session, agent=claude, prompt="build it"]
      words [label="Words", backend=session, agent=claude, prompt="word it"]
      decide [label="Decide", shape=hexagon, asker=words]
      exit [shape=Msquare]
      start -> build -> words -> decide
      decide -> exit [label="[S] Ship"]
      decide -> build [label="[R] Revise"]
    }`);
    const cp = { run_id: "r", node_id: "decide", started: true, visit_counts: { start: 1, build: 1, decide: 1 }, completed: ["start", "build"], node_outcomes: { start: "success", build: "success" } as any, context: { "build.json": "{}" }, at: 1 };
    const at = resumePoint(grown, { status: "running", current_node_id: "decide", node_statuses: [] }, cp)!;
    expect(at).toMatchObject({ node_id: "words", gate: null });
    expect(at.context["build.json"]).toBe("{}");
    // The run made what the gate reads: the gate is asked again as it stands.
    expect(resumePoint(grown, { status: "running", current_node_id: "decide", node_statuses: [] }, { ...cp, completed: ["start", "build", "words"] })!.node_id).toBe("decide");
    // Answered while it was down: taken, never re-made.
    expect(resumePoint(grown, { status: "running", current_node_id: "decide", gate_node_id: "decide", gate_response: "S", node_statuses: [] }, cp)!.node_id).toBe("decide");
  });

  // A failed run resumed at a station (cast workflow resume) is a new attempt: the cap that stops a loop within one
  // attempt (max_visits) counts that attempt's visits only (ct-59974 died at implement's 3 of 3, then its cause was fixed).
  describe("a failed run resumed at a station as a new attempt", () => {
    const capped = () => parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      check [label="Check", shape=parallelogram, max_visits=1, script="mkdir -p $run_dir && echo checked >> $run_dir/check.log"]
      exit [shape=Msquare]
      start -> check
      check -> exit [condition="outcome = success"]
    }`);
    const usedUp = (at: number) => ({ run_id: runId, node_id: "check", started: false, visit_counts: { start: 1, check: 1 }, completed: ["start", "check"], node_outcomes: { start: "success", check: "failure" } as any, context: { "check.visits": "1", kept: "what the run made" }, at });
    const failedAtCheck = (over: Partial<ResumeRow> = {}): ResumeRow => ({
      status: "running",
      current_node_id: "check",
      node_statuses: [
        { node_id: "start", status: "completed", outcome: "success", completed_at: 1 },
        { node_id: "check", status: "failed", outcome: "failure", completed_at: 2 },
      ],
      ...over,
    });

    test("the visits the earlier attempt used count no more, and what it made stays", () => {
      const at = resumePoint(capped(), failedAtCheck({ visits_reset_at: 2000 }), usedUp(1000))!;
      expect(at.visit_counts).toEqual({});
      expect(at.context).toEqual({ kept: "what the run made" });
      // Without the reset the earlier attempt's visits stand.
      expect(resumePoint(capped(), failedAtCheck(), usedUp(1000))!.visit_counts).toEqual({ start: 1, check: 1 });
      // A checkpoint written after the resume is this attempt's own: its visits count.
      expect(resumePoint(capped(), failedAtCheck({ visits_reset_at: 2000 }), usedUp(3000))!.visit_counts).toEqual({ start: 1, check: 1 });
      // Read from the row (no checkpoint on this machine) the same holds.
      expect(resumePoint(capped(), failedAtCheck({ visits_reset_at: 2000 }), null)!.visit_counts).toEqual({});
    });

    test("the station a person named stands, even the one the run finished last before it failed", () => {
      // The checkpoint finished `start` and routed on to `check`; the run is resumed at `start`.
      const routed = { ...usedUp(1000), node_id: "check", completed: ["start"] };
      expect(resumePoint(capped(), failedAtCheck({ current_node_id: "start", visits_reset_at: 2000 }), routed)!.node_id).toBe("start");
      // A runner that died between finishing `start` and reporting `check` still goes on to `check`.
      expect(resumePoint(capped(), failedAtCheck({ current_node_id: "start" }), routed)!.node_id).toBe("check");
    });

    test("a station whose visits the earlier attempt used up runs again, and the run finishes", async () => {
      const runDir = lineRunDir(tmpDir, `line-${runId}`);
      const cp = usedUp(1000);
      fs.mkdirSync(path.dirname(checkpointPath(runDir, runId)), { recursive: true });
      fs.writeFileSync(checkpointPath(runDir, runId), JSON.stringify(cp));
      expect(await runWorkflow(capped(), options({ resume: failedAtCheck() }))).toBe("failed");
      fs.writeFileSync(checkpointPath(runDir, runId), JSON.stringify(cp));
      expect(await runWorkflow(capped(), options({ resume: failedAtCheck({ visits_reset_at: 2000 }) }))).toBe("completed");
      expect(fs.readFileSync(path.join(runDir, "check.log"), "utf-8")).toBe("checked\n");
    }, 30000);
  });

  test("a run paused at a gate whose ask never made a decision asks it again on resume", async () => {
    gateAnswer = "S";
    const outcome = await runWorkflow(graph(), options({ resume: row({ status: "paused", current_node_id: "decide", gate_node_id: "decide" }) }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/workflow-runs/gate")).toBe(true);
  }, 30000);

  test("a run killed mid-station resumes that station, waiting on the hand it left working", async () => {
    hangOn = "/cli/inbox";
    void runWorkflow(graph(), options());
    const runDir = lineRunDir(tmpDir, `line-${runId}`);
    await until(() => readCheckpoint(runDir, runId)?.context["build.conversation_id"] === "conv_build_2"
      && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_build_2"));
    calls.length = 0;
    hangOn = null;

    const resumed = runWorkflow(graph(), options({
      resume: row({ current_node_id: "build", node_statuses: row({}).node_statuses!.slice(0, 2).concat([{ node_id: "build", status: "running", session_id: "jxbuild2" }]) }),
    }));
    // Build ran once in the run's count, not twice: read at the gate, whose answer starts the next attempt.
    await until(() => readCheckpoint(runDir, runId)?.node_id === "decide");
    expect(readCheckpoint(runDir, runId)?.visit_counts.build).toBe(1);
    gateAnswer = "S";
    const outcome = await resumed;
    expect(outcome).toBe("completed");
    // The hand still standing finished the station; no second hand was started.
    expect(calls.some((c) => c.route === "/cli/spawn")).toBe(false);
    expect(calls.find((c) => c.route === "/cli/inbox")?.body.session_ids).toEqual(["conv_build_2"]);
    expect(progress().some((c) => c.body.node_id === "build" && c.body.node_status === "completed" && c.body.session_id === "jxbuild2")).toBe(true);
    expect(progress().some((c) => c.body.node_id === "ship" && c.body.node_status === "completed")).toBe(true);
  }, 30000);

  // The hand was killed with the machine: not live, never finished. Once its
  // heartbeat lapses it reads needs_input, which is no answer: seven Implement
  // runs read theirs as one 3 minutes after a reboot and ended with no handoff
  // (Mac mini, 2026-10-17).
  for (const left of ["working", "needs_input"]) {
    test(`a station whose hand died with its runner (reading ${left}), and was not revived, starts again with the old hand stopped`, async () => {
      hangOn = "/cli/inbox";
      void runWorkflow(graph(), options());
      const runDir = lineRunDir(tmpDir, `line-${runId}`);
      await until(() => readCheckpoint(runDir, runId)?.context["build.conversation_id"] === "conv_build_2"
        && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_build_2"));
      calls.length = 0;
      hangOn = null;
      handRow = (id) => (id === "conv_build_2" ? { id, work_state: left, is_live: false } : { id, work_state: "done", is_live: false });

      gateAnswer = "S";
      const outcome = await runWorkflow(graph(), options({ resume: row({ current_node_id: "build" }), reviveGraceMs: 50 }));
      expect(outcome).toBe("completed");
      expect(calls.some((c) => c.route === "/cli/sessions/kill" && c.body.session === "conv_build_2")).toBe(true);
      expect(calls.filter((c) => c.route === "/cli/spawn").map((c) => c.body.title)).toEqual(["Build"]);
      expect(calls.some((c) => c.route === "/cli/spawn" && c.body.title === "Ground")).toBe(false);
    }, 30000);
  }

  // A done rest files dormant while something the hand holds stays parked (its own run, a blocked task): it finished.
  test("a station whose hand pinned done and reads dormant under a park is not stopped or started again", async () => {
    hangOn = "/cli/inbox";
    void runWorkflow(graph(), options());
    const runDir = lineRunDir(tmpDir, `line-${runId}`);
    await until(() => readCheckpoint(runDir, runId)?.context["build.conversation_id"] === "conv_build_2"
      && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_build_2"));
    calls.length = 0;
    hangOn = null;
    handRow = (id) => (id === "conv_build_2" ? { id, work_state: "dormant", thread_state_status: "done", is_live: false } : { id, work_state: "done", is_live: false });

    gateAnswer = "S";
    const outcome = await runWorkflow(graph(), options({ resume: row({ current_node_id: "build" }), reviveGraceMs: 50 }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/sessions/kill" && c.body.session === "conv_build_2")).toBe(false);
    expect(calls.some((c) => c.route === "/cli/spawn" && c.body.title === "Build")).toBe(false);
  }, 30000);

  test("a station whose hand died with its runner and was revived in the grace goes on with that hand", async () => {
    hangOn = "/cli/inbox";
    void runWorkflow(graph(), options());
    const runDir = lineRunDir(tmpDir, `line-${runId}`);
    await until(() => readCheckpoint(runDir, runId)?.context["build.conversation_id"] === "conv_build_2"
      && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_build_2"));
    calls.length = 0;
    hangOn = null;
    // Dead with the machine for three reads, then revived in its own conversation, working, then done.
    let reads = 0;
    handRow = (id) => {
      if (id !== "conv_build_2") return { id, work_state: "done", is_live: false };
      reads++;
      return reads <= 3 ? { id, work_state: "needs_input", is_live: false } : { id, work_state: reads <= 5 ? "working" : "done", is_live: true };
    };

    gateAnswer = "S";
    const outcome = await runWorkflow(graph(), options({ resume: row({ current_node_id: "build" }), reviveGraceMs: 10_000 }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/spawn" || c.route === "/cli/sessions/kill")).toBe(false);
    expect(progress().some((c) => c.body.node_id === "build" && c.body.node_status === "completed" && c.body.session_id === "jxbuild2")).toBe(true);
    // It settled on the revived hand's own done (its sixth read), not on a dead read.
    const settle = calls.findIndex((c) => c.route === "/cli/sessions/state/get");
    expect(calls.slice(0, settle).filter((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_build_2").length).toBeGreaterThanOrEqual(6);
  }, 30000);

  // Acme's change line: CI (a script) and Review (a session) side by side, joined at Read, which routes on CI's JSON.
  // A daemon restart mid-review resumed the run at Review alone: CI never ran, and Read sent the session a brief
  // for a CI it had not read (ct-98869, 2026-11-21).
  const fanout = () => parseWorkflowSource(`digraph line {
    start [shape=Mdiamond]
    checks [label="CI and review", shape=component]
    ci [label="CI", shape=parallelogram, script="mkdir -p $run_dir && echo ran >> $run_dir/ci.log && echo '{\\"green\\":true}'"]
    review [label="Review", backend=session, agent=claude, prompt="review it"]
    read [label="Read", shape=tripleoctagon]
    brief [label="Brief", shape=parallelogram, script="mkdir -p $run_dir && echo briefed >> $run_dir/route.log"]
    merge [label="Merge", shape=parallelogram, script="mkdir -p $run_dir && echo merged >> $run_dir/route.log"]
    exit [shape=Msquare]
    start -> checks
    checks -> ci
    checks -> review
    ci -> read
    review -> read
    read -> brief [condition="ci.json.green != true"]
    read -> merge [condition="ci.json.green = true"]
    brief -> exit
    merge -> exit
  }`);

  test("a run whose row stands at a fanout branch resumes at the fanout, keeping what finished and waiting on the branch's hand", () => {
    const at = { node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }, { node_id: "review", status: "running", session_id: "jxreview1" }] };
    const checkpoint = { run_id: runId, node_id: "checks", started: true, visit_counts: { start: 1, checks: 1 }, completed: ["start"], node_outcomes: { start: "success" as const }, context: { "review.conversation_id": "conv_review_1", "checks.finished": "ci", "ci.json": "{\"green\":true}" }, at: 1000 };
    const resumed = resumePoint(fanout(), { status: "running", current_node_id: "review", ...at }, checkpoint)!;
    expect(resumed.node_id).toBe("checks");
    expect(resumed.hands).toEqual({ review: "conv_review_1" });
    expect(resumed.finished).toEqual(["ci"]);
    expect(resumed.context["ci.json"]).toBe("{\"green\":true}");
    expect(resumed.visit_counts.checks ?? 0).toBe(0);
    // With no checkpoint on this machine the row alone still puts it at the fanout.
    expect(resumePoint(fanout(), { status: "running", current_node_id: "review", ...at }, null)!.node_id).toBe("checks");
  });

  test("a run killed mid-fanout runs only the branch that had not finished, reattached to its live hand, and the join reads them all", async () => {
    hangOn = "/cli/inbox";
    hangHand = "conv_review_1";
    void runWorkflow(fanout(), options());
    const runDir = lineRunDir(tmpDir, `line-${runId}`);
    await until(() => readCheckpoint(runDir, runId)?.context["review.conversation_id"] === "conv_review_1"
      && readCheckpoint(runDir, runId)?.context["checks.finished"] === "ci"
      && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_review_1"));
    // The branch reported its own node running, but left the run standing at its fanout.
    expect(progress().some((c) => c.body.node_id === "review" && c.body.node_status === "running" && c.body.current_node_id === "checks")).toBe(true);
    expect(progress().some((c) => c.body.current_node_id === "review")).toBe(false);
    calls.length = 0;
    hangOn = null;
    handRow = (id) => (id === "conv_review_1" ? { id, work_state: "done", is_live: true } : { id, work_state: "done", is_live: false });

    // A row an older runner left at the branch.
    const outcome = await runWorkflow(fanout(), options({ resume: row({ current_node_id: "review", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }, { node_id: "review", status: "running", session_id: "jxreview1" }] }) }));
    expect(outcome).toBe("completed");
    expect(calls.some((c) => c.route === "/cli/spawn")).toBe(false);
    // CI finished green before the kill: kept, not run again, and its JSON still routes the join.
    expect(fs.readFileSync(path.join(runDir, "ci.log"), "utf-8")).toBe("ran\n");
    expect(progress().some((c) => c.body.node_id === "ci")).toBe(false);
    expect(progress().some((c) => c.body.node_id === "review" && c.body.node_status === "completed" && c.body.session_id === "jxreview1")).toBe(true);
    expect(fs.readFileSync(path.join(runDir, "route.log"), "utf-8")).toBe("merged\n");
  }, 30000);

  // The change flow's checks: the join routes on the verdict the review wrote on the task during the round. Both runs of
  // Dec 22 (ct-116871, ct-116894) restarted with the review finished and CI still running, and stopped at "No verdict".
  describe("a round restarted during its checks reads the verdicts of its own round", () => {
    const checks = () => parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      checks [label="Checks", shape=component]
      ci [label="CI", backend=session, agent=claude, prompt="run ci"]
      review [label="Review", shape=parallelogram, script="mkdir -p $run_dir && echo ran >> $run_dir/review.log"]
      read [label="Read", shape=tripleoctagon]
      brief [label="Brief", shape=parallelogram, script="echo briefed >> $run_dir/route.log"]
      merge [label="Merge", shape=parallelogram, script="echo merged >> $run_dir/route.log"]
      none [label="No verdict", shape=parallelogram, script="echo no verdict >> $run_dir/route.log"]
      exit [shape=Msquare]
      start -> checks
      checks -> ci
      checks -> review
      ci -> read
      review -> read
      read -> merge [condition="review_verdict = approve"]
      read -> brief [condition="review_verdict = changes"]
      read -> none [condition="review_verdict = none"]
      brief -> checks
      merge -> exit
      none -> exit
    }`);
    let taskId: string;
    let runDir: string;
    beforeEach(() => {
      taskId = `ct-${runId}`;
      runDir = lineRunDir(tmpDir, `line-${taskId}`);
    });
    afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }));

    const reviews = () => { try { return fs.readFileSync(path.join(runDir, "review.log"), "utf-8").trim().split("\n").length; } catch { return 0; } };
    const route = () => fs.readFileSync(path.join(runDir, "route.log"), "utf-8").trim().split("\n");
    /** The review's verdict of one round, written as that round's review runs and standing on the task from then on. */
    const verdictOf = (round: number, verdict: string) => {
      let at = 0;
      return () => {
        if (!at && reviews() >= round) at = fs.statSync(path.join(runDir, "review.log")).mtimeMs;
        return { title: "t", status: "in_progress", ...(at ? { review_verdict: { verdict, at } } : {}) };
      };
    };
    /** Drives the run until its runner dies in `round`, CI still running and that round's review finished. */
    const dieInRound = async (round: number) => {
      const hand = `conv_ci · ${taskId}_${round}`;
      hangOn = "/cli/inbox";
      hangHand = hand;
      void runWorkflow(checks(), options({ taskId }));
      await until(() => readCheckpoint(runDir, runId)?.context["checks.finished"] === "review"
        && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === hand));
      task();
      hangOn = null;
      await new Promise((r) => setTimeout(r, 20));
    };
    const resume = () => runWorkflow(checks(), options({ taskId, resume: row({ current_node_id: "checks", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }] }) }));

    test("a review that approved before the restart merges, and is not run again", async () => {
      task = verdictOf(1, "approve");
      await dieInRound(1);
      expect(await resume()).toBe("completed");
      expect(reviews()).toBe(1);
      expect(route()).toEqual(["merged"]);
    }, 30000);

    test("the round after the restarted one starts its own clock: the restarted round's verdict is not read twice", async () => {
      task = verdictOf(1, "changes");
      await dieInRound(1);
      expect(await resume()).toBe("completed");
      expect(reviews()).toBe(2);
      expect(route()).toEqual(["briefed", "no verdict"]);
    }, 30000);

    test("a second round restarted during its checks still ignores the first round's verdict", async () => {
      task = verdictOf(1, "changes");
      await dieInRound(2);
      expect(await resume()).toBe("completed");
      expect(reviews()).toBe(2);
      expect(route()).toEqual(["briefed", "no verdict"]);
    }, 30000);

    test("a start time is the restarted round's only when the checkpoint stands in that round", () => {
      const cp = (node_id: string, started: boolean) => ({ run_id: runId, node_id, started, visit_counts: {}, completed: ["start"], node_outcomes: {}, context: { "checks.started_at": "1000", "checks.finished": "review" }, at: 2000 });
      const at = { status: "running", current_node_id: "checks" };
      expect(resumePoint(checks(), at, cp("checks", true))!.round_started).toBe(1000);
      expect(resumePoint(checks(), at, cp("checks", false))!.round_started).toBeUndefined();
      // A run moved back to its checks from another station starts a round of its own.
      expect(resumePoint(checks(), at, cp("merge", true))!.round_started).toBeUndefined();
    });
  });

  test("a runner names the attempt of the run it drives in its claim", async () => {
    hangOn = "/cli/workflow-runs/gate";
    void runWorkflow(graph(), options({ attempt: 1_797_318_882_902 }));
    await until(() => calls.some((c) => c.route === "/cli/workflow-runs/gate"));
    hangOn = null;
    expect(runnerClaim(runId)).toMatchObject({ pid: process.pid, attempt: 1_797_318_882_902 });
  });

  test("a run a live runner holds is not driven a second time", async () => {
    const other = Bun.spawn(["sleep", "30"]);
    try {
      fs.mkdirSync(path.dirname(runnerPidFile(runId)), { recursive: true });
      fs.writeFileSync(runnerPidFile(runId), JSON.stringify({ pid: other.pid, at: Date.now() }));
      expect(claimRun(runId)).toEqual({ heldBy: other.pid });
      expect(await runWorkflow(graph(), options({ resume: row({ current_node_id: "decide", gate_node_id: "decide", gate_response: "S" }) }))).toBe("invalid");
      expect(calls).toEqual([]);
    } finally {
      other.kill();
    }
    await other.exited;
    // Its holder gone, the run is free to claim.
    const claim = claimRun(runId);
    expect("release" in claim).toBe(true);
    if ("release" in claim) claim.release();
    expect(fs.existsSync(runnerPidFile(runId))).toBe(false);
  }, 30000);
});

describe("workflow/runResume a runner left over from an attempt that ended", () => {
  // ct-94073 and ct-97432 (2026-12-15): each was cancelled and resumed within half a minute. Its runner, waiting in
  // Ready to land, looks for the run's end every 30 s and found it running again, so it held the run on: the daemon
  // refused the new attempt's runner ("already driven by pid ...") and its sweep passed over a run with a live runner.
  // Both sat at Cleared for an hour, until their runners were stopped by hand.
  const made = 1_797_250_000_000;
  const resumed = 1_797_318_882_902;
  let stateDir: string;
  let origDir: string | undefined;
  let runId: string;
  const procs: Array<ReturnType<typeof Bun.spawn>> = [];

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-leftover-state-"));
    origDir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = stateDir;
    runId = `run-leftover-${Math.random().toString(36).slice(2, 10)}`;
  });

  afterEach(async () => {
    for (const p of procs.splice(0)) {
      p.kill();
      await p.exited;
    }
    if (origDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = origDir;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  /** A runner in a process of its own, holding the run through claimRun as a runner takes it. */
  async function runnerHolding(attempt: number): Promise<ReturnType<typeof Bun.spawn>> {
    const script = path.join(stateDir, `runner-${procs.length}.ts`);
    fs.writeFileSync(script, `import { claimRun } from ${JSON.stringify(path.join(import.meta.dir, "runResume.ts"))};\nclaimRun(${JSON.stringify(runId)}, ${attempt});\nsetInterval(() => {}, 1 << 30);\n`);
    const p = Bun.spawn([process.execPath, script], { env: { ...process.env, CODECAST_DIR: stateDir }, stdout: "ignore", stderr: "inherit" });
    procs.push(p);
    await pollUntil(() => liveRunnerPid(runId) === p.pid, "the runner's claim on the run", { ms: 15_000 });
    return p;
  }

  test("the runner the cancelled attempt left is stopped, and the resumed attempt takes the run", async () => {
    // As on union-line-3: claimed at 07:01:34 by a CLI that wrote no attempt, the run resumed at 07:14:42.
    const left = Bun.spawn(["sleep", "300"]);
    procs.push(left);
    fs.mkdirSync(path.dirname(runnerPidFile(runId)), { recursive: true });
    fs.writeFileSync(runnerPidFile(runId), JSON.stringify({ pid: left.pid, at: resumed - 788_000 }));
    // Live, so the daemon took it for the run's runner and refused the new one.
    expect(liveRunnerPid(runId)).toBe(left.pid);
    // The sweep resumes the run instead of passing over it, and the launch stops the leftover first.
    expect(currentRunnerPid(runId, resumed)).toBeNull();
    expect(await clearWayForAttempt(runId, resumed)).toEqual({ stopped: left.pid });
    expect(await left.exited).not.toBe(0);
    expect(left.signalCode).toBe("SIGTERM");
    // The new attempt's runner takes the run, naming its attempt.
    const claim = claimRun(runId, resumed);
    expect("release" in claim).toBe(true);
    expect(runnerClaim(runId)).toMatchObject({ pid: process.pid, attempt: resumed });
    if ("release" in claim) claim.release();
  }, 30_000);

  test("a runner on the attempt the run is on keeps it; one on an earlier attempt gives way", async () => {
    const current = await runnerHolding(resumed);
    expect(currentRunnerPid(runId, resumed)).toBe(current.pid);
    expect(await clearWayForAttempt(runId, resumed)).toEqual({ heldBy: current.pid });
    expect(liveRunnerPid(runId)).toBe(current.pid);
    current.kill();
    await current.exited;

    const earlier = await runnerHolding(made);
    expect(currentRunnerPid(runId, resumed)).toBeNull();
    expect(await clearWayForAttempt(runId, resumed)).toEqual({ stopped: earlier.pid });
    expect(await earlier.exited).not.toBe(0);
    expect(liveRunnerPid(runId)).toBeNull();
  }, 30_000);

  test("whether a claim is left over, by the attempt it names or else by when it was taken", () => {
    const claim = (over: Partial<{ at: number; attempt: number }>) => ({ pid: 1, at: made, ...over });
    expect(leftoverClaim(claim({ attempt: made }), resumed)).toBe(true);
    expect(leftoverClaim(claim({ attempt: resumed }), resumed)).toBe(false);
    // A row that read ahead of its claim, which no resume makes, never stops a runner.
    expect(leftoverClaim(claim({ attempt: resumed + 1 }), resumed)).toBe(false);
    // Unread, the run's attempt stops no runner.
    expect(leftoverClaim(claim({ attempt: made }), undefined)).toBe(false);
    // A claim an older CLI wrote names no attempt: taken well before the resume, it is left over; inside the clock's
    // slack, or after, it is the new attempt's.
    expect(leftoverClaim(claim({ at: resumed - 788_000 }), resumed)).toBe(true);
    expect(leftoverClaim(claim({ at: resumed - CLAIM_CLOCK_SLACK_MS + 1_000 }), resumed)).toBe(false);
    expect(leftoverClaim(claim({ at: resumed + 9_000 }), resumed)).toBe(false);
    expect(leftoverClaim(claim({ at: 0 }), resumed)).toBe(false);
  });

  test("a run's attempt is when it was last resumed as a new attempt, else when it was made", () => {
    expect(runAttempt({ created_at: made })).toBe(made);
    expect(runAttempt({ created_at: made, visits_reset_at: resumed })).toBe(resumed);
    expect(runAttempt(null)).toBeUndefined();
  });

  test("stopping a runner that will not exit says which, and stopping none is nothing", async () => {
    expect(await stopRunner(runId)).toBeNull();
    // A process that ignores SIGTERM stands in for a runner stuck in its exit, signalled only once it ignores it.
    const ready = path.join(stateDir, "ignoring");
    const stuck = Bun.spawn(["sh", "-c", `trap '' TERM; touch '${ready}'; while :; do sleep 1; done`]);
    procs.push(stuck);
    await pollUntil(() => fs.existsSync(ready), "the stand-in ignoring SIGTERM");
    fs.mkdirSync(path.dirname(runnerPidFile(runId)), { recursive: true });
    fs.writeFileSync(runnerPidFile(runId), JSON.stringify({ pid: stuck.pid, at: made }));
    await expect(stopRunner(runId, "ct-94073", 300)).rejects.toThrow(`The runner on ct-94073 (pid ${stuck.pid}) did not stop`);
    expect(await clearWayForAttempt(runId, resumed)).toEqual({ heldBy: stuck.pid });
    stuck.kill("SIGKILL");
  }, 30_000);
});

describe("workflow/runResume restartsForNewerFlow", () => {
  test("a runner is restarted when its run, waiting at a gate, moved onto newer flow versions: once per move, and only while the daemon may resume it", () => {
    const moved = { status: "paused", restart_at: 1_000 };
    expect(restartsForNewerFlow(moved, undefined, true)).toBe(true);
    // Mid-station work is never cut short: the runner is restarted when the run next waits at a gate.
    expect(restartsForNewerFlow({ status: "running", restart_at: 1_000 }, undefined, true)).toBe(false);
    expect(restartsForNewerFlow({ status: "paused", restart_at: null }, undefined, true)).toBe(false);
    expect(restartsForNewerFlow(moved, 1_000, true)).toBe(false);
    expect(restartsForNewerFlow({ status: "paused", restart_at: 2_000 }, 1_000, true)).toBe(true);
    // Out of resumes for now: a stopped runner would not be started again, so it keeps running.
    expect(restartsForNewerFlow(moved, undefined, false)).toBe(false);
  });
});

describe("workflow/runResume resumePoint", () => {
  test("without a checkpoint the row's finished nodes are the run's history", () => {
    const p = resumePoint(graph(), {
      status: "running", current_node_id: "decide", gate_node_id: "decide", gate_response: "S",
      node_statuses: [
        { node_id: "build", status: "completed", outcome: "success", session_id: "jxb", completed_at: 3 },
        { node_id: "start", status: "completed", outcome: "success", completed_at: 1 },
        { node_id: "decide", status: "running" },
      ],
    }, null)!;
    expect(p.node_id).toBe("decide");
    expect(p.completed).toEqual(["start", "build"]);
    expect(p.context["build.session_id"]).toBe("jxb");
    expect(p.gate).toEqual({ node_id: "decide", response: "S", open: false });
    expect(p.from).toBe("row");
  });

  test("a runner that died between finishing a node and reporting the next keeps its route", () => {
    const p = resumePoint(graph(), { status: "running", current_node_id: "present", node_statuses: [{ node_id: "present", status: "completed", outcome: "success" }] }, {
      run_id: "r", node_id: "decide", started: false, visit_counts: { build: 1, present: 1 }, completed: ["start", "ground", "build", "present"],
      node_outcomes: { build: "success", present: "success" }, context: { "build.outcome": "success", "present.outcome": "success" }, at: 1,
    })!;
    expect(p.node_id).toBe("decide");
    expect(p.visit_counts).toEqual({ build: 1, present: 1 });
    // The gate was never asked: the resume asks it.
    expect(p.gate).toEqual({ node_id: "decide", response: null, open: false });
  });

  test("a row moved off the checkpoint's node keeps the values the run made, and counts each finished node once (a stale card rebuilt from fresh)", () => {
    const p = resumePoint(graph(), {
      status: "running", current_node_id: "build",
      node_statuses: [{ node_id: "start", status: "completed", outcome: "partial_success", completed_at: 1 }, { node_id: "build", status: "completed", outcome: "success", completed_at: 2 }],
    }, {
      run_id: "r", node_id: "decide", started: true, visit_counts: { build: 3, decide: 1 }, completed: ["start", "build"],
      node_outcomes: { build: "success" }, context: { worktree: "agentwatch-trial-ct-1", "red.json": "{\"dir\":\"/x\"}", "start.outcome": "success" }, at: 1,
    })!;
    expect(p.node_id).toBe("build");
    expect(p.context.worktree).toBe("agentwatch-trial-ct-1");
    expect(p.context["red.json"]).toBe('{"dir":"/x"}');
    expect(p.context["start.outcome"]).toBe("partial_success");
    expect(p.visit_counts).toEqual({ start: 1 });
    expect(p.from).toBe("row");
  });

  test("a station the row records as carried resumes as the success the graph routed it as, still marked carried", () => {
    const p = resumePoint(graph(), { status: "running", current_node_id: "decide", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }, { node_id: "build", status: "completed", outcome: "carried", completed_at: 2 }] }, null)!;
    expect(p.node_outcomes.build).toBe("success");
    expect(p.context["build.outcome"]).toBe("success");
    expect(p.context["build.carried"]).toBe("true");
    expect(p.context.outcome).toBe("success");
  });

  test("a row stands mid-run once a runner reported past its start, and not before", () => {
    expect(isMidRun({ status: "pending", node_statuses: [] })).toBe(false);
    // Running at a station no runner ever reported on: run-daemon refuses it, so a resume leaves such a run pending.
    expect(isMidRun({ status: "running", current_node_id: "bind", node_statuses: [] })).toBe(false);
    expect(isMidRun({ status: "running", current_node_id: "decide", node_statuses: [{ node_id: "start", status: "completed" }] })).toBe(true);
    expect(isMidRun({ status: "completed", current_node_id: "exit", node_statuses: [{ node_id: "exit", status: "completed" }] })).toBe(false);
    expect(resumePoint(graph(), { status: "running", current_node_id: "gone" }, null)).toBeNull();
    expect(checkpointPath("/x", "r1")).toBe("/x/runs/r1.json");
  });
});

describe("workflow/runResume readCheckpoint", () => {
  test("a run whose graph was renamed finds its checkpoint in the run directory the old graph gave it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-"));
    fs.mkdirSync(path.join(root, "agentwatch-trial-r3-ct-1", "runs"), { recursive: true });
    fs.writeFileSync(path.join(root, "agentwatch-trial-r3-ct-1", "runs", "th7.json"), JSON.stringify({ run_id: "th7", node_id: "decide", context: { worktree: "agentwatch-trial-r3-ct-1" } }));
    expect(readCheckpoint(path.join(root, "agentwatch-trial-ct-1"), "th7")?.context.worktree).toBe("agentwatch-trial-r3-ct-1");
    expect(readCheckpoint(path.join(root, "agentwatch-trial-ct-1"), "other")).toBeNull();
  });
});

describe("workflow/runResume paneReplaceable (one run, one pane)", () => {
  test("a pane running its runner, or created moments ago, is never replaced; a pane back at its shell is", () => {
    expect(paneReplaceable(null, 1000)).toBe(true);
    expect(paneReplaceable({ command: "bun", runner: false, createdS: 0 }, 10_000)).toBe(false);
    expect(paneReplaceable({ command: "bash", runner: false, createdS: 1000 }, 1000 + PANE_CLAIM_GRACE_S - 1)).toBe(false);
    expect(paneReplaceable({ command: "-zsh", runner: false, createdS: 1000 }, 1000 + PANE_CLAIM_GRACE_S)).toBe(true);
  });

  test("a pane started with the runner as its command shows its wrapper's sh, and is never replaced while it stands", () => {
    expect(paneReplaceable({ command: "sh", runner: true, createdS: 0 }, 10_000)).toBe(false);
  });
});

describe("workflow/runResume deadRunPanes", () => {
  test("a run pane back at an idle shell closes; a live runner (typed in, or the pane's own command), a fresh shell and other sessions stay", () => {
    const now = 1_800_000_000;
    const old = now - DEAD_RUN_PANE_IDLE_S - 1;
    expect(deadRunPanes([
      { session: "wf-8h0tdw", command: "bash", runner: false, activityS: old },
      { session: "wf-8h0tdw", command: "bash", runner: false, activityS: old },
      { session: "wf-8gwa6d", command: "-zsh", runner: false, activityS: old },
      { session: "wf-8h01x4", command: "cast", runner: false, activityS: old },
      { session: "wf-8h0ek6", command: "bash", runner: false, activityS: now - 60 },
      { session: "wf-8h0gate", command: "sh", runner: true, activityS: old },
      { session: "cc-claude-abc", command: "bash", runner: false, activityS: old },
    ], now)).toEqual(["wf-8h0tdw", "wf-8gwa6d"]);
  });

  test("closing kills each dead pane's session through the daemon's tmux, and a listing that fails closes nothing", async () => {
    const now = 1_800_000_000;
    const calls: string[][] = [];
    const tmux = async (args: string[]) => { calls.push(args); return args[0] === "list-panes" ? `wf-aaaaaa|${now - DEAD_RUN_PANE_IDLE_S - 5}|bash|0\nwf-bbbbbb|${now - 99_999}|cast|0\nwf-cccccc|${now - 99_999}|sh|1\n` : ""; };
    await closeDeadRunPanes(tmux, () => {}, now);
    expect(calls.slice(1)).toEqual([["kill-session", "-t", "=wf-aaaaaa"]]);
    const none: string[][] = [];
    await closeDeadRunPanes(async (args) => { none.push(args); throw new Error("no server"); }, () => {}, now);
    expect(none).toHaveLength(1);
  });
});
