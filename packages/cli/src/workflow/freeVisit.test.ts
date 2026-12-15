// The clash loop (Nov 5): Eval found the change clashing with main, the run rebuilt, and by its next Eval main had
// moved again. Each round spent one of Build's three visits, and ten runs ran out of them on clashes alone. A route
// marked `free_visit` sends the run back without spending a visit, up to the node's max_free_visits.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow } from "./runner.js";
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
