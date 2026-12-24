import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { parseWorkflowSource } from "./parser.js";
import { lineRunDir, runWorkflow, type RunOptions } from "./runner.js";
import { automaticResumeRefusal, runPaneCommand, SEND_NOT_RESUMED, type ResumeRow } from "./runResume.js";
import { deviceId } from "../remote/device.js";

// A line-deploy run whose runner died at Send is not sent again by the daemon's own resume (dp-5774, Dec 15): the
// timeout had already failed it, and the resumed Send waited for a worktree to send an old sha hours late.

describe("automaticResumeRefusal", () => {
  test("a line-deploy's Send is refused, with the cause", () => {
    expect(automaticResumeRefusal("line-deploy", "send")).toBe(SEND_NOT_RESUMED);
  });

  test("every other station of a line-deploy, and every other flow's Send, resumes as before", () => {
    for (const node of ["ci", "gate", "rollout", "live", "finish", "watch", "returned"]) expect(automaticResumeRefusal("line-deploy", node)).toBeNull();
    for (const slug of ["change", "line", "onefix", undefined]) expect(automaticResumeRefusal(slug, "send")).toBeNull();
  });

  test("only the daemon's resume launches its runner as automatic", () => {
    expect(runPaneCommand(["cast"], "run1", { log: "l", path: "p", automatic: true }).slice(-5)).toEqual(["cast", "workflow", "run-daemon", "run1", "--automatic"]);
    expect(runPaneCommand(["cast"], "run1", { log: "l", path: "p" }).slice(-4)).toEqual(["cast", "workflow", "run-daemon", "run1"]);
  });

  test("a runner of a run without memory starts with its switches in its env, and any other runner's command is unchanged", () => {
    const plain = runPaneCommand(["cast"], "run1", { log: "l", path: "p" });
    expect(runPaneCommand(["cast"], "run1", { log: "l", path: "p", env: {} })).toEqual(plain);
    const quiet = runPaneCommand(["cast"], "run1", { log: "l", path: "p", env: { CODECAST_NO_MEMORY: "1", GROK_MEMORY: "0" } });
    expect(quiet.slice(quiet.indexOf("/usr/bin/env"))).toEqual(["/usr/bin/env", "CODECAST_NO_MEMORY=1", "GROK_MEMORY=0", "cast", "workflow", "run-daemon", "run1"]);
    expect(quiet.slice(0, quiet.indexOf("/usr/bin/env"))).toEqual(plain.slice(0, plain.indexOf("cast")));
  });
});

describe("a resumed runner at a line-deploy's Send", () => {
  let tmpDir: string;
  let stateDir: string;
  let marks: string;
  let origFetch: typeof fetch;
  let origLog: typeof console.log;
  let origDir: string | undefined;
  let calls: Array<{ route: string; body: any }>;
  let runId: string;

  const graph = () => parseWorkflowSource(`digraph line_deploy {
    start [shape=Mdiamond]
    ci [shape=parallelogram, script="echo ci >> ${marks}"]
    send [label="Send", shape=parallelogram, timeout=60, script="echo send >> ${marks}"]
    finish [shape=parallelogram, script="echo finish >> ${marks}"]
    returned [label="Returned", shape=parallelogram, script="echo returned >> ${marks}; printf %s $last_error > ${marks}.note"]
    exit [shape=Msquare]
    start -> ci
    ci -> send [condition="outcome = success"]
    send -> finish [condition="outcome = success"]
    send -> returned [condition="outcome = failure"]
    finish -> exit
    returned -> exit
  }`);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-autoresume-test-"));
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-autoresume-state-"));
    marks = path.join(tmpDir, "marks.log");
    origDir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = stateDir;
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    calls = [];
    runId = `run-autoresume-${Math.random().toString(36).slice(2, 10)}`;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ route: String(url).replace(/^https?:\/\/[^/]+/, ""), body: JSON.parse(init?.body || "{}") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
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

  // The row a runner that died at `at` leaves: the stations before it done, `at` still running.
  const row = (at: string): ResumeRow => {
    const order = ["start", "ci", "send"];
    return {
      status: "running",
      current_node_id: at,
      runner_device: deviceId(),
      node_statuses: order.slice(0, order.indexOf(at) + 1).map((id, i) => (id === at
        ? { node_id: id, status: "running" }
        : { node_id: id, status: "completed", outcome: "success", completed_at: i + 1 })),
    };
  };
  const options = (extra: Partial<RunOptions>): RunOptions => ({
    cwd: tmpDir, runId, runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, flowSlug: "line-deploy", ...extra,
  });
  const ran = () => (fs.existsSync(marks) ? fs.readFileSync(marks, "utf-8").trim().split("\n") : []);
  const sendReport = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === "send" && c.body.node_status && c.body.node_status !== "running");

  test("the daemon's resume fails Send with its cause, without running it, and goes on to Returned", async () => {
    expect(await runWorkflow(graph(), options({ resume: row("send"), automaticResume: true }))).not.toBe("invalid");
    expect(ran()).toEqual(["returned"]);
    const [report] = sendReport();
    expect(report?.body.node_status).toBe("failed");
    expect(report?.body.result_preview).toContain(SEND_NOT_RESUMED);
    // Returned hands the cause on as its argument (line-deploy's `--note $last_error`); left empty, the shell drops it.
    expect(fs.readFileSync(`${marks}.note`, "utf-8")).toContain(SEND_NOT_RESUMED);
  });

  test("a person's resume at Send runs it", async () => {
    await runWorkflow(graph(), options({ resume: row("send") }));
    expect(ran()).toEqual(["send", "finish"]);
    expect(sendReport()[0]?.body.node_status).toBe("completed");
  });

  test("the daemon's resume at another station runs it, and Send after it", async () => {
    await runWorkflow(graph(), options({ resume: row("ci"), automaticResume: true }));
    expect(ran()).toEqual(["ci", "send", "finish"]);
  });

  test("the daemon's resume of another flow at its Send runs it", async () => {
    await runWorkflow(graph(), options({ resume: row("send"), automaticResume: true, flowSlug: "change" }));
    expect(ran()).toEqual(["send", "finish"]);
  });
});
