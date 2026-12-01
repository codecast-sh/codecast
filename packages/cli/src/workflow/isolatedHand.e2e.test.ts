// A line station's isolated hand runs only in its own worktree (isolatedStart.ts, Union ct-104207). The runner, on the
// machine the hand runs on, records that worktree as it spawns the hand, so a delivery that finds the hand unstarted
// holds its brief instead of starting it blank in the run's checkout: on Dec 1 line-5's daemon never ran a start for
// ct-73144's Build, and delivery started the hand in /home/ubuntu/work/union-mobile/outreach. The real runner on a
// real git checkout; the harness is changeFlow.testkit.ts.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { blankStartRefusal, isolatedStartOf } from "../isolatedStart.js";
import { run, server, useChangeFlowSandbox, world } from "./changeFlow.testkit";
import { parseWorkflowSource } from "./parser";

useChangeFlowSandbox();

const graph = parseWorkflowSource(`digraph iso {
  graph [label="Iso"]
  start [shape=Mdiamond]
  build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
  review [label="Review", backend=session, agent=claude, prompt="read it"]
  exit [shape=Msquare]
  start -> build -> review -> exit
}`);

describe("a run's isolated hand", () => {
  test("is recorded with its worktree as the runner spawns it, before any start; a shared hand is not", async () => {
    const w = world({ ci: [], review: [] });
    const s = server(w);
    expect(await run(w, false, undefined, graph)).toBe("completed");
    const [build, review] = s.spawned;
    expect(build.isolated).toBe(true);
    const name = build.worktree_name as string;
    expect(name).toBeTruthy();
    expect(isolatedStartOf("conv_review_1")).toBe(name);
    expect(blankStartRefusal("conv_review_1")).toBe(`it runs only in its worktree ${name}, which a delivery cannot make`);
    expect(JSON.parse(fs.readFileSync(`${process.env.CODECAST_DIR}/isolated-starts.json`, "utf-8")).conv_review_1.worktree).toBe(name);
    expect(review.isolated).toBeUndefined();
    expect(isolatedStartOf("conv_review_2")).toBeNull();
    expect(blankStartRefusal("conv_review_2")).toBeNull();
  }, 120_000);
});
