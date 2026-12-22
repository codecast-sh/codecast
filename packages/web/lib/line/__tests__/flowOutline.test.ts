// The outline of a flow (flowOutline.ts), read from graphs the CLI's own parser produced: each fixture is a small
// .cast beside its JSON, regenerated with fixtures/flowOutline/gen.ts, so the graph shapes are the parser's.
import { describe, expect, test } from "bun:test";
import { stationsOfNodes } from "../flowStations";
import { firstPlainSentence, flowOutline, scriptComment, sections, thirdPerson } from "../flowOutline";
import { flowDiagram } from "../flowDiagram";
import { SHIPPED_FLOWS } from "../shippedFlows.generated";
import change from "./fixtures/flowOutline/change.json";
import queue from "./fixtures/flowOutline/queue.json";
import loop from "./fixtures/flowOutline/loop.json";
import land from "./fixtures/flowOutline/land.json";
import detour from "./fixtures/flowOutline/detour.json";

const outlineOf = (f: { nodes: any[]; edges: any[] }) => flowOutline(f as any, stationsOfNodes(f.nodes));

describe("flowOutline", () => {
  test("a shipped flow's outline runs the path its graph draws, to the end every passing run reaches", () => {
    const shipped = (slug: string) => SHIPPED_FLOWS.find((f) => f.slug === slug)! as any;
    // personal rounds on its own results: every stage the graph draws, without the optional Left for you.
    const personal = shipped("personal");
    expect(outlineOf(personal).stages.map((s) => s.label)).toEqual(flowDiagram(personal).steps.map((s) => s.label));
    // line's success edges also name a category; its outline still goes past Verify to Review, Ship and the end.
    const line = outlineOf(shipped("line"));
    expect(line.stages.map((s) => s.label)).toEqual(expect.arrayContaining(["Verify", "Review", "Ship"]));
    expect(line.end).not.toBeNull();
  });

  test("a script's comment is its whole first sentence, without references to docs", () => {
    expect(scriptComment("# The rebase station (the-line.md L12): a card waits hours for its answer and\n# main moves on meanwhile. More.\nbun x")).toBe("The rebase station: a card waits hours for its answer and main moves on meanwhile.");
    expect(scriptComment("# The proof after the build (LE8): the reproduction passes now.")).toBe("The proof after the build: the reproduction passes now.");
  });

  test("a detour reached before a main stage goes on to it, and one reached after it goes back", () => {
    const o = outlineOf(detour);
    expect(o.stages.map((s) => s.label)).toEqual(["Push", "Merge"]);
    const route = (from: string, to: string) => o.aside.find((s) => s.label === from)!.routes.find((r) => r.to === to)!;
    expect(route("CI", "Merge").back).toBe(false);
    expect(route("Wait for main", "Merge").back).toBe(true);
  });

  test("a segment of one session reads as that session, said by the segment's description, with its subagent and its ends", () => {
    const o = outlineOf(change);
    expect(o.stages.map((s) => s.label)).toEqual(["Drive the landing"]);
    const [drive] = o.stages;
    expect(drive.who).toBe("agent");
    expect(drive.does).toBe("One session pushes, has the change judged and lands it");
    expect(drive.helpers).toEqual(["Posts the card a person answers"]);
    expect(drive.procedure.map((p) => p.title)).toEqual(["How a round goes", "Waiting"]);
    expect(drive.limits).toEqual(["48h timeout"]);
    expect(o.end).toBe("Merged");
    expect(o.ends.map((e) => [e.label, e.stop])).toEqual([["Not merged: dropped", true], ["Not merged", true]]);
    expect(o.rules.map((r) => r.text)).toContain("land is the only way main moves.");
  });

  test("the path goes on past a station that only ends the run when the station before has a success edge on", () => {
    const o = outlineOf(queue);
    expect(o.stages.map((s) => s.label)).toEqual(["Queue", "Build", "Watch"]);
    expect(o.stages[2].does).toBe("Watches production until the harm is gone");
    expect(o.end).toBe("Exit");
    // Stopped leads only to the flow's own end, so it is an outcome of its own, said by its name.
    expect(o.ends.map((e) => e.label)).toEqual(["Stopped"]);
    expect(o.aside).toEqual([]);
  });

  test("the builder's fix stations are ways back, never stages, and a segment's exit its flow routes on is no end", () => {
    const o = outlineOf(loop);
    expect(o.stages.map((s) => s.label)).toEqual(["Land"]);
    expect(o.aside.map((s) => [s.label, s.who])).toEqual([["Fix findings", "builder"], ["Resolve conflict", "builder"]]);
    expect(o.aside[0].does).toBe("Fix each point here, in this checkout.");
    expect(o.stages[0].routes.map((r) => [r.when, r.to, r.back])).toEqual([["changes asked", "Fix findings", true], ["conflict", "Resolve conflict", true]]);
    expect(o.ends.map((e) => e.label)).toEqual([]);
  });

  test("a segment read alone has its own exits as its ends", () => {
    const o = outlineOf(land);
    expect(o.stages.map((s) => s.label)).toEqual(["Push"]);
    expect(o.end).toBe("Merged");
    expect(o.ends.map((e) => e.label).sort()).toEqual(["Changes asked", "Does not fit main"]);
  });
});

describe("prompt words", () => {
  test("the first sentence a person can read cold: no $variable, no lead-in to a list, no file reference", () => {
    expect(firstPlainSentence("You drive $task_id to main. You own the landing until main holds it.")).toBe("Owns the landing until main holds it.");
    expect(firstPlainSentence("What the review found:\n\nFix each point here, in this checkout.")).toBe("Fix each point here, in this checkout.");
    expect(firstPlainSentence("@change/drive.md")).toBeNull();
  });

  test("sections need two headings to count as a procedure", () => {
    expect(sections("Intro.\n\n## Only one\n\nText.")).toEqual([]);
    expect(sections("## A\n\nThe first thing this station does.\n\n## B\n\nThe second thing this station does.").map((x) => x.gist)).toEqual(["The first thing this station does.", "The second thing this station does."]);
  });

  test("a sentence to the session is said of the stage, both verbs of a pair included", () => {
    expect(thirdPerson("You decide whether this problem deserves a build.")).toBe("Decides whether this problem deserves a build.");
    expect(thirdPerson("You are the last reader before the core team.")).toBe("The last reader before the core team.");
    expect(thirdPerson("You never fix the code yourself and never argue a finding's merits.")).toBe("Never fixes the code itself and never argues a finding's merits.");
    expect(thirdPerson("The builder knows the change.")).toBe("The builder knows the change.");
  });
});
