// The clash loop (Nov 5): Eval found the change clashing with main, the run rebuilt, and by its next Eval main had
// moved again. Each round spent one of Build's three visits, and ten runs ran out of them on clashes alone. A route
// marked `free_visit` sends the run back without spending a visit, up to the node's max_free_visits.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFileSync } from "node:child_process";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { writeFrozenChange } from "./flowChangeFile.js";
import { lineRunsRoot } from "./runDirs.js";
import type { ResumeRow } from "./runResume.js";
import { deviceId } from "../remote/device.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
isolateCodecastDirEachTest("cast-wf-state-");

describe("workflow/runner (a round that spends no visit)", () => {
  let tmpDir: string;
  let origLog: typeof console.log;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-free-")); origLog = console.log; console.log = () => {}; });
  afterEach(() => { console.log = origLog; fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // Eval clashes `clashes` times, then passes; Build takes 2 visits and `free` clash rounds.
  const line = (clashes: number, free: number, mark = true) => {
    const n = path.join(tmpDir, "evals");
    return parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [shape=parallelogram, max_visits=2, max_free_visits=${free}, script="true"]
      eval [shape=parallelogram, script="k=$(cat ${n} 2>/dev/null || echo 0); k=$((k+1)); echo $k > ${n}; if [ $k -le ${clashes} ]; then echo '{\\"clash\\": true}'; exit 1; fi"]
      exit [shape=Msquare]
      start -> build -> eval
      eval -> exit [condition="outcome = success"]
      eval -> build [condition="outcome = failure and eval.json.clash = true"${mark ? `, free_visit="build"` : ""}]
    }`);
  };

  test("clash rounds up to the node's free visits spend none of its visits", async () => {
    expect(await runWorkflow(line(3, 3), { cwd: tmpDir })).toBe("completed");
  });

  test("past its free visits a clash round counts again, and the cap stops the run", async () => {
    expect(await runWorkflow(line(3, 1), { cwd: tmpDir })).toBe("failed");
  });

  test("an edge without the mark spends a visit as before", async () => {
    expect(await runWorkflow(line(2, 3, false), { cwd: tmpDir })).toBe("failed");
  });

  // After a gate clears the counts, the first round back can come along a free edge (the line's red CI after Ship).
  test("a free edge's entry spends no visit even as the node's first", async () => {
    const n = path.join(tmpDir, "checks");
    const graph = (mark: boolean) => parseWorkflowSource(`digraph first {
      start [shape=Mdiamond]
      ship [shape=parallelogram, script="true"]
      build [shape=parallelogram, max_visits=1, max_free_visits=1, script="true"]
      check [shape=parallelogram, script="k=$(cat ${n} 2>/dev/null || echo 0); k=$((k+1)); echo $k > ${n}; [ $k -gt 1 ]"]
      exit [shape=Msquare]
      start -> ship
      ship -> build [${mark ? `free_visit="build"` : `label="red"`}]
      build -> check
      check -> exit [condition="outcome = success"]
      check -> build [condition="outcome = failure"]
    }`);
    expect(await runWorkflow(graph(true), { cwd: tmpDir })).toBe("completed");
    fs.rmSync(n);
    expect(await runWorkflow(graph(false), { cwd: tmpDir })).toBe("failed");
  });

  // A segment's stations run as <node>__<id> (Union's Merge is land__merge): its free edge marks the station by that
  // name, so a Merge that goes round again while still in line for the lease spends none of its visits (ct-111622).
  test("a segment's free edge spends no visit of its station, which the run knows by the segment's name", async () => {
    const n = path.join(tmpDir, "asks");
    fs.mkdirSync(path.join(tmpDir, ".codecast", "flows"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".codecast", "flows", "land.cast"), `digraph land {
      graph [kind="segment", label="Land"]
      start [shape=Mdiamond]
      merge [shape=parallelogram, max_visits=1, max_free_visits=2, script="k=$(cat ${n} 2>/dev/null || echo 0); k=$((k+1)); echo $k > ${n}; [ $k -gt 2 ] || exit 10"]
      landed [shape=Msquare]
      start -> merge
      merge -> merge [condition="merge.exit_code = 10", label="still in line", free_visit="merge"]
      merge -> landed [condition="outcome = success"]
    }`);
    const graph = parseWorkflowSource(`digraph change { start [shape=Mdiamond] land [flow="land"] exit [shape=Msquare] start -> land -> exit }`, tmpDir);
    expect(graph.edges.find((e) => e.from === "land__merge" && e.to === "land__merge")?.free_visit).toBe("land__merge");
    expect(await runWorkflow(graph, { cwd: tmpDir })).toBe("completed");
    expect(fs.readFileSync(n, "utf-8").trim()).toBe("3");
  });
});

// ct-111694: the server kept no clock across Merge's asks in place, because a free entry reported the same visit count
// as a resume or a reask. The runner now says which entries were free, and only those.
describe("workflow/runner (what a free entry tells the server)", () => {
  let tmpDir: string;
  let origLog: typeof console.log;
  let origFetch: typeof fetch;
  let calls: Array<{ route: string; body: any }>;
  let onReport: (body: any) => void;
  const runId = "run-free-report";
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-wf-free-report-"));
    // A repository keeps its runs' files in its own git directory. Outside one they share a temp folder with every other test's runs.
    execFileSync("git", ["init", "-q", tmpDir]);
    origLog = console.log; console.log = () => {};
    origFetch = globalThis.fetch;
    calls = []; onReport = () => {};
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      if (route === "/cli/workflow-runs/progress") onReport(body);
      return new Response(JSON.stringify(route.endsWith("/poll-gate") ? { status: "running" } : {}), { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => { console.log = origLog; globalThis.fetch = origFetch; fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // Merge exits with the next code in `codes` each time it runs: 10 is "still in line" (free), 11 spends a visit.
  const land = (codes: number[]) => {
    const seq = path.join(tmpDir, "codes"), n = path.join(tmpDir, "asks");
    fs.writeFileSync(seq, codes.join("\n") + "\n");
    fs.rmSync(n, { force: true });
    return parseWorkflowSource(`digraph land {
      start [shape=Mdiamond]
      merge [shape=parallelogram, max_visits=3, max_free_visits=3, script="k=$(cat ${n} 2>/dev/null || echo 0); k=$((k+1)); echo $k > ${n}; exit $(sed -n \\"\${k}p\\" ${seq})"]
      landed [shape=Msquare]
      start -> merge
      merge -> merge [condition="merge.exit_code = 10", label="still in line", free_visit="merge"]
      merge -> merge [condition="merge.exit_code = 11", label="again"]
      merge -> landed [condition="outcome = success"]
    }`);
  };
  const options = (extra: Partial<RunOptions> = {}): RunOptions => ({ cwd: tmpDir, runId, apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra });
  const entries = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress" && c.body.node_id === "merge" && c.body.node_status === "running")
    .map((c) => ({ visits: c.body.visits, free: c.body.free_visit ?? false }));

  test("the report after a free self-loop says it was free; the first entry does not", async () => {
    expect(await runWorkflow(land([10, 0]), options())).toBe("completed");
    expect(entries()).toEqual([{ visits: 1, free: false }, { visits: 1, free: true }]);
  });

  test("the runner's first report names the branch the run was given, and none when it was given none (ct-117744)", async () => {
    const named = () => calls.filter((c) => c.body.runner_device).map((c) => c.body.branch);
    expect(await runWorkflow(land([0]), options())).toBe("completed");
    expect(named()).toEqual([undefined]);
    calls = [];
    writeFrozenChange(path.join(lineRunsRoot(tmpDir), `land-${runId}`), { source: "task", base: "", tip: "", branch: "codecast/session-x", worktree: "session-x", paths: [], shared: [], held: [] } as any);
    expect(await runWorkflow(land([0]), options())).toBe("completed");
    expect(named()).toEqual(["codecast/session-x"]);
  });

  test("the report after a self-loop that spends a visit carries no flag", async () => {
    expect(await runWorkflow(land([11, 0]), options())).toBe("completed");
    expect(entries()).toEqual([{ visits: 1, free: false }, { visits: 2, free: false }]);
  });

  test("a runner resumed from the checkpoint written after a free self-loop says the entry was free", async () => {
    // The first runner dies as it enters Merge again: its checkpoint already routes there along the free edge.
    let saved: { file: string; body: string } | null = null;
    onReport = (body) => {
      if (saved || body.node_id !== "merge" || body.node_status !== "running" || !body.free_visit) return;
      const file = (fs.readdirSync(lineRunsRoot(tmpDir), { recursive: true }) as string[]).map((f) => path.join(lineRunsRoot(tmpDir), f)).find((f) => f.endsWith(path.join("runs", `${runId}.json`)))!;
      saved = { file, body: fs.readFileSync(file, "utf-8") };
    };
    expect(await runWorkflow(land([10, 0]), options())).toBe("completed");
    expect(saved).not.toBeNull();
    expect(JSON.parse(saved!.body)).toMatchObject({ node_id: "merge", started: false, context: { "merge.free_visit": "1" } });
    fs.writeFileSync(saved!.file, saved!.body);
    calls = []; onReport = () => {};
    const row: ResumeRow = { status: "running", current_node_id: "merge", runner_device: deviceId(), node_statuses: [
      { node_id: "start", status: "completed", outcome: "success", completed_at: 1 },
      { node_id: "merge", status: "failed", outcome: "failure", completed_at: 2 },
    ] };
    expect(await runWorkflow(land([0]), options({ resume: row }))).toBe("completed");
    expect(entries()).toEqual([{ visits: 1, free: true }]);
  });
});
