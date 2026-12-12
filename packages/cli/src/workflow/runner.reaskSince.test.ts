// ct-109650: between a gate's answer and the card it asks again, the runner keeps what sent the run back (a conflict
// with main, a review's findings, an approval the flow would not take) and hands it to the gate, so the re-asked card
// says why it is asked again.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser.js";
import { gatePayload } from "./runner.js";
import { noteSinceAnswer } from "./reaskSince.js";

const graph = () => {
  const g = parseWorkflowSource(`digraph g {
    start [shape=Mdiamond]
    decide [shape=hexagon, prompt="Land it?"]
    conflicted [shape=parallelogram, script="true"]
    conflict [shape=Msquare, stop="$conflicted.output"]
    approved [shape=parallelogram, script="true"]
    exit [shape=Msquare]
    start -> decide
    decide -> approved [label="[S] Approve merge"]
    approved -> conflicted
    conflicted -> conflict
    conflict -> decide
    decide -> exit [label="[D] Drop"]
  }`);
  (g.nodes.get("conflict") as any).segment_exit = "stop";
  return g;
};

describe("a gate asked again carries what stopped the run since its answer (ct-109650)", () => {
  test("a first ask sends nothing", () => {
    const g = graph();
    expect("reask_since" in gatePayload(g.nodes.get("decide")!, g, {})).toBe(false);
  });

  test("segment stops and failed stations since the answer reach the gate's payload; an answer starts over", () => {
    const g = graph();
    const ctx: Record<string, string> = {};
    noteSinceAnswer(g.nodes.get("decide")!, g, ctx, "s");
    ctx["approved.output"] = "An approval from Cam does not land this change: it changes what the broker is told, so the card is asked again.";
    noteSinceAnswer(g.nodes.get("approved")!, g, ctx, "failure");
    ctx["conflicted.output"] = "conflict: ct-7 does not rebase onto origin/main, which changed live-call.md\nmore detail";
    noteSinceAnswer(g.nodes.get("conflicted")!, g, ctx, "success");
    noteSinceAnswer(g.nodes.get("conflict")!, g, ctx, "failure");
    // The same stop twice is said once.
    noteSinceAnswer(g.nodes.get("conflict")!, g, ctx, "failure");
    expect(gatePayload(g.nodes.get("decide")!, g, ctx).reask_since).toEqual([
      "An approval from Cam does not land this change: it changes what the broker is told, so the card is asked again.",
      "conflict: ct-7 does not rebase onto origin/main, which changed live-call.md",
    ]);

    noteSinceAnswer(g.nodes.get("decide")!, g, ctx, "s");
    expect("reask_since" in gatePayload(g.nodes.get("decide")!, g, ctx)).toBe(false);
  });

  test("a gate sent back for a card that was never posted keeps the list, and only the last three stops are kept", () => {
    const g = graph();
    const ctx: Record<string, string> = {};
    for (const n of ["one", "two", "three", "four"]) {
      ctx["approved.output"] = n;
      noteSinceAnswer(g.nodes.get("approved")!, g, ctx, "failure");
    }
    ctx["human.gate.no_card"] = "Land it?";
    noteSinceAnswer(g.nodes.get("decide")!, g, ctx, "success");
    expect(gatePayload(g.nodes.get("decide")!, g, ctx).reask_since).toEqual(["two", "three", "four"]);
  });
});
