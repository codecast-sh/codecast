// The outline of a flow (flowOutline.ts), read from graphs the CLI's own parser produced: each fixture is a small
// .cast beside its JSON, regenerated with fixtures/flowOutline/gen.ts, so the graph shapes are the parser's.
import { describe, expect, test } from "bun:test";
import { stationsOfNodes } from "../flowStations";
import { firstPlainSentence, flowOutline, jobSentence, scriptComment, sections, thirdPerson } from "../flowOutline";
import { flowDiagram } from "../flowDiagram";
import { SHIPPED_FLOWS } from "../shippedFlows.generated";
import { STATIONS, TEXTS } from "../shippedFlowStations.generated";
import { segmentTopOf } from "@codecast/shared/contracts/flowPool";
import change from "./fixtures/flowOutline/change.json";
import queue from "./fixtures/flowOutline/queue.json";
import loop from "./fixtures/flowOutline/loop.json";
import land from "./fixtures/flowOutline/land.json";
import detour from "./fixtures/flowOutline/detour.json";
import nested from "./fixtures/flowOutline/nested.json";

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

  // The words as the page loads them: the shipped snapshot, its texts unpacked.
  const TEXT = ["prompt", "guide", "script", "system", "doc"];
  const shippedOutline = (f: any) => flowOutline(f, Object.fromEntries(Object.entries(STATIONS[f.slug] ?? {}).map(([id, d]) => [id, Object.fromEntries(Object.entries(d).map(([k, v]) => [k, TEXT.includes(k) ? TEXTS[v as number] : v]))])) as any);
  const flat = (ss: any[]): any[] => ss.flatMap((s) => [s, ...flat(s.inner)]);
  const everyStage = (o: ReturnType<typeof flowOutline>) => flat([...o.stages, ...o.aside, ...o.ways.flatMap((w) => w.stages)]);

  test("no shipped flow puts a variable, a result file or an operator on the page", () => {
    const raw: string[] = [];
    for (const f of SHIPPED_FLOWS) {
      const o = shippedOutline(f);
      const said = [...everyStage(o).flatMap((s) => [s.does, ...s.routes.map((r: any) => r.when)]), ...o.ends.flatMap((e) => [e.label, ...e.when]), ...o.ways.map((w) => w.when), ...o.rules.map((r) => r.text)];
      for (const x of said) if (x && /\$\w|\.json\b|\.cast\b|[<>={}]|(^|[\s(])--[a-z]/.test(x)) raw.push(`${f.slug}: ${x}`);
      // A rule is said of the stage, once: never to the agent, never again under its description.
      for (const r of o.rules) if (/\byour?\b/i.test(r.text) || everyStage(o).some((s) => s.label === r.from && s.does && r.text.toLowerCase().endsWith(s.does.toLowerCase()))) raw.push(`${f.slug}: ${r.text}`);
      // A condition that only names the graph's fields ("mode not line") says nothing: the route stands without one.
      for (const s of everyStage(o)) for (const r of s.routes) if (/\w (is )?not (line|true|false)\b|( and .*){2}/.test(r.when)) raw.push(`${f.slug}: ${r.when}`);
    }
    expect(raw).toEqual([]);
  });

  test("every way a shipped flow ends is on its page, a failure sent to its passing end included", () => {
    const missing: string[] = [];
    for (const f of SHIPPED_FLOWS as any[]) {
      const o = shippedOutline(f);
      const label = (id: string) => f.nodes.find((n: any) => n.id === id)?.label;
      const names = new Set([o.end, ...o.ends.map((e) => e.label)]);
      for (const e of f.edges) {
        const to = f.nodes.find((n: any) => n.id === e.to);
        if (to?.type !== "exit" || to.segment_exit) continue;
        const from = segmentTopOf(e.from);
        // A station that only ends the run (Park) is said by its own name.
        const own = f.edges.filter((x: any) => segmentTopOf(x.from) === from).every((x: any) => f.nodes.find((n: any) => n.id === segmentTopOf(x.to))?.type === "exit");
        if (!names.has(to.label) && !(own && names.has(label(from)))) missing.push(`${f.slug}: ${e.from} -> ${to.label}`);
      }
      if (f.slug === "line" || f.slug === "prototype") expect(o.ends.find((e) => e.label === "Not merged")).toMatchObject({ stop: true, from: ["Ship"] });
    }
    expect(missing).toEqual([]);
  });

  test("every end names stages the page shows, by the names it shows them", () => {
    const lost: string[] = [];
    for (const f of SHIPPED_FLOWS as any[]) {
      const o = shippedOutline(f);
      const shown = new Set(everyStage(o).map((s) => s.label));
      for (const e of o.ends) for (const from of e.from) if (!shown.has(from)) lost.push(`${f.slug}: ${e.label} from ${from}`);
    }
    expect(lost).toEqual([]);
    const change = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "change"));
    expect(change.ends.find((e) => e.label === "Deploy failed")!.from).toEqual(["Deploy"]);
  });

  test("a segment's stop the flow sends on only in some cases is an end of the run as well", () => {
    const change = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "change"));
    const from = (label: string) => change.ends.find((e) => e.label === label)?.from ?? [];
    // Land goes back for a red CI alone; Check only for a failed check, with a session to fix it.
    for (const label of ["Not merged", "Still in line", "Conflict"]) expect(from(label)).toContain("Land");
    for (const label of ["No check command", "Not checked here", "Checks failed"]) expect(from(label)).toEqual(["Check"]);
    // Decide's stops are each routed whatever they say, so none ends the run there under its own name.
    expect(from("Not presented")).toEqual([]);
    expect(from("No person needed")).toEqual([]);
  });

  test("a stop two segments down that no edge takes every time ends the run too, said by its name", () => {
    const o = outlineOf(nested);
    // Gate's Revise always goes on to Land's Sent back, which goes to Fix; Not presented goes on only for a revise.
    expect(o.ends.map((e) => [e.label, e.from])).toEqual([["Not presented", ["Gate"]]]);
    expect(o.stages[0].routes.map((r) => [r.when, r.to])).toEqual([["sent back", "Fix"]]);
  });

  test("two stages of one name are told apart in the ends each reaches", () => {
    const change = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "change"));
    // The edge into each end says which review it leaves.
    expect(change.ends.find((e) => e.label === "Review never finished")!.from).toEqual(["Review (in CI and review)"]);
    expect(change.ends.find((e) => e.label === "No verdict")!.from).toEqual(["Review"]);
  });

  test("a stage on the path with one other route says it is a choice; one off the path just goes there", () => {
    const of = (slug: string, label: string) => { const o = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === slug)); return everyStage(o).find((s) => s.label === label)!.routes.map((r: any) => [r.when, r.to]); };
    expect(of("intent", "Read")).toEqual([["otherwise", "Verify card"]]);
    expect(of("climb", "Mode")).toEqual([["otherwise", "Promote"]]);
    expect(of("change", "Branch moved")).toEqual([["", "PR"]]);
  });

  test("a person's card offers its options, never the fallback beside them as an answer", () => {
    const of = (slug: string) => everyStage(shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === slug))).find((s) => s.label === "Decide")!.routes.map((r: any) => [r.when, r.to]);
    expect(of("line")).toEqual([["Revise", "Reopen"]]);
    expect(of("prototype")).toEqual([["Revise", "Reopen"]]);
    expect(of("climb")).toContainEqual(["otherwise", "Promote"]);
  });

  test("a stage the flow has twice keeps its sentence: only words other stages share are boilerplate", () => {
    const reviews = everyStage(shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "change"))).filter((s) => /^Review\b/.test(s.label));
    expect(reviews.map((s) => s.does)).toEqual(Array(2).fill("Its verdict decides whether this branch reaches a person as a change worth shipping."));
  });

  test("a way the start itself chooses is read on its own, each stage said with what leads there", () => {
    const o = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "change"));
    expect(o.ways.map((w) => w.when)).toEqual(["straight to main"]);
    expect(o.ways[0].stages.filter((s) => s.label === "Fix findings").map((s) => s.from)).toEqual([["Check"], ["Review"]]);
    for (const s of o.ways[0].stages.slice(1)) expect(s.from).not.toEqual([]);
    // Its passing stages come first, in order, and name only the routes that leave them.
    expect(o.ways[0].stages.slice(0, 4).map((s) => s.label)).toEqual(["Check", "Review", "Land", "Deploy"]);
    expect(o.ways[0].stages[1].routes.map((r) => r.when)).toEqual(["changes asked"]);
    expect(o.aside.map((s) => s.label)).not.toContain("Land");
  });

  test("a fan-out's branch that goes on the same way whether it passes or fails names no route", () => {
    const checks = shippedOutline(SHIPPED_FLOWS.find((f) => f.slug === "personal")).stages.find((s) => s.label === "Check and review")!;
    expect(checks.inner.flatMap((s) => s.routes)).toEqual([]);
  });

  test("a stage says its job, or nothing: never what it is given or who reads it", () => {
    expect(jobSentence("Implement task $task_id: $task_title\n\nYou are building the one change that makes the failing check pass. The person who decides on it sees the proof.")).toBe("Building the one change that makes the failing check pass.");
    expect(jobSentence("You turn task $task_id into acceptance criteria. The reviewer sees only the title.")).toBe("Turns the task into acceptance criteria.");
    expect(jobSentence("You are the Find check station of a ship flow for task $task_id: $task_title. Your job is to find the check that must pass. You only find it: do not run it.")).toBe("Find the check that must pass.");
    expect(jobSentence("You are the reviewer for task $task_id: $task_title\n\nYour verdict decides whether this branch ships. You receive only the branch.")).toBe("Its verdict decides whether this branch ships.");
    expect(jobSentence("A build is expensive, so check one thing: has anything settled the problem?")).toBe("Has anything settled the problem?");
    expect(jobSentence("The change has just landed on main. The deploy is what the docs say it is.")).toBeNull();
  });

  test("a script's comment that is about files, or runs into a list, says no more than its words", () => {
    expect(scriptComment("# The eval station (LE8): the command writes $run_dir/reps.json for the card.")).toBeNull();
    expect(scriptComment("# The Land station (personal.cast): pushes the commit, records it as the merge ($run_dir/merge.json), and stops.\n#   next  ship")).toBe("Pushes the commit, records it as the merge, and stops.");
  });

  test("a script's comment is its whole first sentence, without references to docs", () => {
    expect(scriptComment("# The rebase station (the-line.md L12): a card waits hours for its answer and\n# main moves on meanwhile. More.\nbun x")).toBe("A card waits hours for its answer and main moves on meanwhile.");
    expect(scriptComment("# The proof after the build (LE8): the reproduction passes now.")).toBe("The proof after the build: the reproduction passes now.");
  });

  test("a detour reached before a main stage goes on to it, and one reached after it goes back", () => {
    const o = outlineOf(detour);
    expect(o.stages.map((s) => s.label)).toEqual(["Push", "Merge"]);
    const route = (from: string, to: string) => o.aside.find((s) => s.label === from)!.routes.find((r) => r.to === to)!;
    expect(route("CI", "Merge").back).toBe(false);
    expect(route("Wait for main", "Merge").back).toBe(true);
  });

  test("a segment of one session reads as that session, said by the flow's own description, with its subagent and its ends", () => {
    const o = outlineOf(change);
    expect(o.stages.map((s) => s.label)).toEqual(["Drive the landing"]);
    const [drive] = o.stages;
    expect(drive.who).toBe("agent");
    // With one stage, what the flow does is what the stage does; a flow that says nothing leaves it to the segment.
    expect(drive.does).toBe("One driver session lands the change");
    expect(outlineOf({ ...change, description: null }).stages[0].does).toBe("One session pushes, has the change judged and lands it");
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
