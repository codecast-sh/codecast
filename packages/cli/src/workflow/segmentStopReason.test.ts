// A segment's stop exit that no edge of the flow takes ends the run with the exit's own words. Land's Not merged
// (ship.cast `unshipped`, stop="The change was not merged. $ship.output") carries why `cast ship land` refused; the
// run read "no outgoing edge from land__unshipped (outcome failure)" instead and the reason was lost (ct-111061,
// ct-110984, ct-110194, 2026-12-14).
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseWorkflowSource } from "./parser.js";
import { runWorkflow, type RunOptions } from "./runner.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";

isolateCodecastDirEachTest();

let dir = "";
let origFetch: typeof fetch;
let origLog: typeof console.log;
let calls: Array<{ route: string; body: any }> = [];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "segstop-")));
  origFetch = globalThis.fetch;
  origLog = console.log;
  console.log = () => {};
  calls = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    calls.push({ route, body: JSON.parse(init?.body || "{}") });
    if (route === "/cli/work/get") return new Response(JSON.stringify({ title: "Make it good", status: "in_progress" }));
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = origFetch;
  console.log = origLog;
  fs.rmSync(dir, { recursive: true, force: true });
});

const failReason = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress" && c.body.fail_reason).map((c) => String(c.body.fail_reason)).pop() ?? "";

function flow(parentEdges: string) {
  fs.writeFileSync(path.join(dir, "tland.cast"), `digraph tland {
    graph [kind="segment", label="Land"]
    start [shape=Mdiamond]
    ship [label="Land", shape=parallelogram, script="echo 'cast ship land refused c08ac5e: waiting for the lease on acme/app'; exit 1"]
    shipped [shape=Msquare, label="Merged"]
    unshipped [shape=Msquare, label="Not merged", stop="The change was not merged. $ship.output"]
    start -> ship
    ship -> shipped [condition="outcome = success"]
    ship -> unshipped [condition="outcome = failure"]
  }`);
  return parseWorkflowSource(`digraph change {
    graph [label="Change"]
    start [shape=Mdiamond]
    land [flow="tland"]
    fix [label="Fix", shape=parallelogram, script="echo fixed"]
    exit [shape=Msquare, label="Done"]
    start -> land
    ${parentEdges}
    fix -> exit
  }`, dir);
}

const options = () => ({ cwd: dir, runId: "run-1", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 }) as RunOptions;

test("a stop exit no edge takes fails the run with the exit's words, not a dead end", async () => {
  // As the change flow's direct path: Land's failure is routed only for a conflict, so Not merged has no edge.
  const graph = flow(`land -> exit [condition="outcome = success"]\n    land -> fix [condition="outcome = failure and land.exit = conflict"]`);
  expect(await runWorkflow(graph, options())).toBe("failed");
  expect(failReason()).not.toContain("no outgoing edge");
  expect(failReason()).toContain("The change was not merged.");
  expect(failReason()).toContain("cast ship land refused c08ac5e: waiting for the lease on acme/app");
}, 30_000);

test("a stop exit an edge takes still routes there", async () => {
  const graph = flow(`land -> exit [condition="outcome = success"]\n    land -> fix [condition="outcome = failure"]`);
  expect(await runWorkflow(graph, options())).toBe("completed");
  expect(failReason()).toBe("");
}, 30_000);
