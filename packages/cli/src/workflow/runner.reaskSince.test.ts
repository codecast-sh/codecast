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

  test("a stop whose first line only introduces what follows keeps the next line with it (sd-6623)", () => {
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      decide [shape=hexagon, prompt="Land it?"]
      brief [shape=parallelogram, script="true"]
      changes [shape=Msquare, stop="CI or a review found something:\\n$brief.output"]
      start -> decide
      decide -> brief [label="[S] Approve merge"]
      brief -> changes
      changes -> decide
    }`);
    (g.nodes.get("changes") as any).segment_exit = "stop";
    const ctx: Record<string, string> = {};
    noteSinceAnswer(g.nodes.get("decide")!, g, ctx, "s");
    // The shape Union's line.ts brief writes: a heading per source, then its findings.
    ctx["brief.output"] = "## The reviewer asked for changes\n- high line.ts:40 the push token is minted before the rebase\n- low README.md:3 names the old check";
    noteSinceAnswer(g.nodes.get("changes")!, g, ctx, "failure");
    expect(gatePayload(g.nodes.get("decide")!, g, ctx).reask_since).toEqual([
      "CI or a review found something: The reviewer asked for changes - high line.ts:40 the push token is minted before the rebase",
    ]);

    // The CI-red shape (landingText.ts changeBrief): heading, the bare run URL, a blank line, then each failing test.
    noteSinceAnswer(g.nodes.get("decide")!, g, ctx, "s");
    ctx["brief.output"] = "## CI is red on ab12cd34ef (branch codecast/nopr, on main 1234567890)\nhttps://github.com/x/y/actions/runs/123456789\n\n- **landing > pushes as the app** (src/landing.test.ts:88) [test]\n## The reviewer asked for changes\n- high line.ts:40 x";
    noteSinceAnswer(g.nodes.get("changes")!, g, ctx, "failure");
    const [since] = gatePayload(g.nodes.get("decide")!, g, ctx).reask_since!;
    expect(since).toBe("CI or a review found something: CI is red on ab12cd34ef (branch codecast/nopr, on main 1234567890) - **landing > pushes as the app** (src/landing.test.ts:88) [test]");
    expect(since.length).toBeLessThanOrEqual(240);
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
