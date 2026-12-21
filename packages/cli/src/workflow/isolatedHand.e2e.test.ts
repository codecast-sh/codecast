// A line station's isolated hand runs only in its own worktree (isolatedStart.ts, Union ct-104207). The runner, on the
// machine the hand runs on, records that worktree as it spawns the hand, so a delivery that finds the hand unstarted
// holds its brief instead of starting it blank in the run's checkout: on Dec 1 line-5's daemon never ran a start for
// ct-73144's Build, and delivery started the hand in the run's main checkout. The real runner on a
// real git checkout; the harness is changeFlow.testkit.ts.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { blankStartRefusal, isolatedStartOf } from "../isolatedStart.js";
import { git, run, server, useChangeFlowSandbox, world } from "./changeFlow.testkit";
import { parseWorkflowSource } from "./parser";
import { runSlug } from "./runner";

useChangeFlowSandbox();

const graph = parseWorkflowSource(`digraph iso {
  graph [label="Iso"]
  start [shape=Mdiamond]
  build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
  review [label="Review", backend=session, agent=claude, prompt="read $branch"]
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
    // The change's branch is held by its own tree (change-ct-9), not Build's: Build's work is on Build's own branch.
    expect(review.prompt).toContain(`read codecast/${name}`);
    expect(isolatedStartOf("conv_review_2")).toBeNull();
    expect(blankStartRefusal("conv_review_2")).toBeNull();
  }, 120_000);
});

// ct-111649: a run started with `--branch claude-md-rulings` went through the isolated Fix, which renamed the run's
// branch to codecast/<worktree>, a branch that never existed, and Land reported "nothing was merged" for a change
// that had landed.
describe("a --branch run through an isolated station", () => {
  test("keeps the branch it named for every station after it", async () => {
    const named = parseWorkflowSource(`digraph change {
      graph [label="Change"]
      start [shape=Mdiamond]
      fix [label="Fix", backend=session, agent=claude, prompt="fix it", isolated=true]
      review [label="Review", backend=session, agent=claude, prompt="read $branch"]
      exit [shape=Msquare]
      start -> fix -> review -> exit
    }`);
    const w = world({ ci: [], review: [] });
    // `cast flow run --branch feat` made the run's worktree on that branch before the run started (flowCommand.ts).
    const name = runSlug(named, { task_id: "ct-9" }, "run");
    git(w.root, "worktree", "add", "-q", `${w.root}/.codecast/worktrees/${name}`, "feat");
    const s = server(w);
    expect(await run(w, false, undefined, named)).toBe("completed");
    const [fix, review] = s.spawned;
    expect(fix.worktree_name).toBe(name);
    expect(review.prompt).toContain("read feat");
    expect(review.prompt).not.toContain(`codecast/${name}`);
  }, 120_000);
});
