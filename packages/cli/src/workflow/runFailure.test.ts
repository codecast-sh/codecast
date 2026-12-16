// What a failed station's output comes to on a task (ct-85594): a check's
// failing steps in one line, never its JSON; and a flow on the check segment sends a
// check the machine could not run to a stop of the machine's, not to the session.
import { describe, expect, test } from "bun:test";
import { evalCondition } from "./condition";
import { parseWorkflowSource } from "./parser";
import { handedBack, outputSummary, roundsOut, taskStopCard } from "./runFailure";
import { SEGMENTED_FLOW } from "./segmentedFlow.testkit";
import type { WorkflowRunState } from "./types";

// The check output Jason's laptop printed on ct-85594 (Nov 13), trimmed.
const CT_85594 = {
  ok: false,
  steps: [
    { name: "typecheck", ok: true, detail: "no error from this change" },
    { name: "test database", ok: true, detail: "none: the Postgres at localhost:5432 answers, but the test schema could not be built (check-0.log: role \"postgres\" does not exist)", log: "" },
    { name: "touched tests (1372)", ok: false, detail: `exit 1; failed without a database: ${Array.from({ length: 20 }, (_, i) => `tests/unit/t${i}.test.ts`).join(", ")}`, log: "check-2.log" },
    { name: "prompt fidelity (eval-judge, ops-agent)", ok: true, detail: "passed" },
  ],
  logs: "/Users/someone/code/acme-mobile/.git/worktrees/change-ct-85594/cast-line",
};

describe("outputSummary", () => {
  test("a check's JSON comes to its failing steps, each cut short, with no JSON in it", () => {
    const text = `${JSON.stringify(CT_85594)}\ncheck: touched tests (1372)\n Failed files:\n   tests/unit/t0.test.ts`;
    const said = outputSummary(text, CT_85594);
    expect(said.startsWith("touched tests (1372) (exit 1; failed without a database: tests/unit/t0.test.ts")).toBe(true);
    expect(said).not.toContain("{");
    expect(said).not.toContain("typecheck");
    expect(said.length).toBeLessThanOrEqual(400);
  });

  test("plain output comes to its last line that says what went wrong", () => {
    expect(outputSummary("building\nerror: a.txt says bad, expected good\ndone in 2s\n")).toBe("error: a.txt says bad, expected good");
    expect(outputSummary("all quiet\n")).toBe("all quiet");
  });

  test("a line that counts nothing wrong says nothing about what went wrong", () => {
    // ct-112332's Check (run th7f48q5) on a machine with no room left: three programs passed, then cast check gave up,
    // and its stop quoted "✓ evals: 0 errors" as the reason.
    const full = [
      "$ bash scripts/flow-check.sh",
      "✓ cli: 0 errors (pass 1s old, watcher started by this call)",
      "✓ evals: 0 errors (pass 0s old, watcher started by this call)",
      "  waiting for the evals typecheck pass to finish… (a first pass on a big program takes minutes)",
      "cast: hint: wait, then run `cast check cli web convex` again; `cast queue` shows which watchers hold the room (do not use --fresh)",
      "flow-check: cast check exited 75 again with no verdict; exiting 2 (Not checked here)",
    ].join("\n");
    expect(outputSummary(full)).toBe("flow-check: cast check exited 75 again with no verdict; exiting 2 (Not checked here)");
    const red = "✗ web: 1 error\nweb/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n✓ convex: 0 errors\n";
    expect(outputSummary(red)).toBe("web/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(outputSummary("Found 0 errors. Watching for file changes.\n0 failed, 12 passed\nno errors in 3 files\ndone in 2s\n")).toBe("done in 2s");
  });
});

describe("a flow built on the shipped check segment routes a check the machine could not run to the machine's stop", () => {
  test("check's exits read through the flow's own routes", () => {
    const graph = parseWorkflowSource(SEGMENTED_FLOW);
    const route = (from: string, ctx: Record<string, string>) =>
      graph.edges.filter((e) => e.from === from && (!e.condition || evalCondition(e.condition, ctx))).map((e) => e.to);
    // The check's command: exit 2 is the machine's, any other failure is the change's.
    const check = { "line.commands.check": "make check" };
    expect(route("check__verify", { ...check, outcome: "failure", "check__verify.exit_code": "2" })).toEqual(["check__unjudged"]);
    expect(route("check__verify", { ...check, outcome: "failure", "check__verify.exit_code": "1" })).toEqual(["check__failed"]);
    // A repository that names no check command stops at its own stop, never at the change's or the machine's.
    expect(route("check__verify", { "line.commands.check": "", outcome: "failure", "check__verify.exit_code": "1" })).toEqual(["check__nocheck"]);
    expect(route("check__verify", { "line.commands.check": "", outcome: "failure", "check__verify.exit_code": "2" })).toEqual(["check__nocheck"]);
    expect(graph.nodes.get("check__nocheck")?.stop).toContain("names no check command");
    expect(route("check__unjudged", { outcome: "failure", "check__unjudged.json": JSON.stringify({ exit: "unjudged" }) })).toEqual(["unchecked"]);
    expect(route("check__failed", { outcome: "failure", "check__failed.json": JSON.stringify({ exit: "failed" }) })).toEqual(["fix_check"]);
    expect(graph.nodes.get("unchecked")?.machine).toBe(true);
    expect(graph.nodes.get("check__failed")?.stop).toContain("$check__verify.summary");
    expect(graph.nodes.get("check__unjudged")?.stop).toContain("$check__verify.summary");
  });
});

describe("taskStopCard", () => {
  test("a station's error the reason already carries is said once", () => {
    const graph = parseWorkflowSource(`digraph g { start [shape=Mdiamond] x [label="X"] start -> x }`);
    const err = "This run's change came from no session, so nobody can work on what the run found.";
    const state = { failReason: err, context: { last_error: err }, currentNodeId: "x", completed: [], visitCounts: {} } as unknown as WorkflowRunState;
    expect(taskStopCard(graph, state, "ct-1").body).toBe("");
  });

  // ct-102217: the task read in_review + blocked from the run before's stop, so the run read handoff=blocked, and its
  // own refreeze error went out as "Fix findings handed the problem back".
  const brief = parseWorkflowSource(`digraph g { start [shape=Mdiamond] brief [label="Fix findings"] start -> brief }`);
  const err = "Could not freeze session jx7be5w's change again: git could not tell whether e04b9a619c is in 1a2b3c4d5e's history";
  const at = (ctx: Record<string, string>) => ({ failReason: err, context: { last_error: err, handoff: "blocked", ...ctx }, currentNodeId: "brief", completed: [], visitCounts: {} }) as unknown as WorkflowRunState;

  test("a run its station's own error stopped says that error, never that the session handed the problem back", () => {
    const state = at({ stopped_on_error: "brief" });
    expect(handedBack(state)).toBeNull();
    const card = taskStopCard(brief, state, "ct-102217");
    expect(card.summary).not.toContain("handed the problem back");
    expect(card.summary).toContain("git could not tell whether");
  });

  test("a hand that handed off blocked, with no error of the run's own, still reads as handed back", () => {
    expect(handedBack(at({}))).toBe("blocked");
    expect(taskStopCard(brief, at({}), "ct-1").summary).toBe("Fix findings handed the problem back: it is blocked. The problem waits in review.");
    // An error at an earlier station is not this stop's.
    expect(handedBack(at({ stopped_on_error: "review" }))).toBe("blocked");
  });

  // Union ct-97798: the card put "**Changes asked**" over nothing, since that station's output was only its exit's JSON.
  test("a station out of rounds whose sender said nothing shows no heading over nothing", () => {
    const loop = parseWorkflowSource(`digraph g { start [shape=Mdiamond] a [label="A", shape=parallelogram, max_visits=2, script="true"] b [label="B", shape=parallelogram, script="exit 1"] start -> a a -> b b -> a }`);
    const state = { failReason: "max_visits=2 exceeded on a", context: { "b.outcome": "failure", "b.output": '{"exit": "x"}', "b.json": '{"exit": "x"}' }, currentNodeId: "a", completed: ["a", "b", "a", "b"], visitCounts: { a: 3, b: 2 } } as unknown as WorkflowRunState;
    expect(roundsOut(loop, state)).toEqual({ visits: 2, sentBack: "b", ran: "ran 2 times, the most this flow allows, and B sent the last round back", detail: "" });
    expect(taskStopCard(loop, state, "ct-1").body).toBe("**A ran 2 times, the most this flow allows, and B sent the last round back.** The task is parked in review as blocked.");
  });
});
