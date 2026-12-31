// A change flow whose one driver session lands the change (Union's drive.cast), stopped after the landing, run by the
// real runner on a real git branch. ct-118731's driver put its change on main, its Deploy then timed out, and the run's
// end told the session the change was not merged and to run it again: only stations named merge, ship or land counted
// as landing one. A run that only reads a branch still claims nothing, wherever the branch is. The harness is
// changeFlow.testkit.ts.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser";
import { git, run, server, useChangeFlowSandbox, world } from "./changeFlow.testkit";

useChangeFlowSandbox();

/** One session in a segment of its own, then a stage that fails: Union's change flow, its proof run, or a review run of that shape. */
const flow = (station: "drive" | "review", passes: string, attrs = "") => parseWorkflowSource(`digraph change {
  graph [kind="line", label="Change", takes="task,branch"]
  start [shape=Mdiamond]
  ${station} [flow="${station}"${attrs}]
  after [label="Go live", shape=parallelogram, script="echo 'production is not live'; exit 1"]
  exit [shape=Msquare]
  stuck [shape=Msquare, label="Stuck", stop="$last_error"]
  stopped [shape=Msquare, label="Not merged", stop="$stop_reason"]
  start -> ${station}
  ${station} -> after [condition="outcome = success"]
  ${station} -> stopped
  after -> exit [condition="outcome = success"]
  after -> stuck
}`, undefined, { resolveFlow: (slug) => (slug === station ? { src: `digraph ${station} {
  graph [kind="segment", label="${station}", params="dry_run="]
  start [shape=Mdiamond]
  ${station} [label="The session", backend=session, agent=claude, prompt="Do it. $dry_run"]
  done [shape=Msquare, label="Done"]
  stopped [shape=Msquare, label="Stopped", stop="$${station}.json.why"]
  start -> ${station}
  ${station} -> done [condition="${station}.json.${passes}"]
  ${station} -> stopped
}` } : null) });
const DRIVE = flow("drive", "outcome = merged");
const PROOF = flow("drive", "outcome = merged", ', dry_run="--dry-run"');
const REVIEW = flow("review", "verdict = ship");

/** How the run ended, as its session reads it. `onMain`: main holds the change as a squash, as a driver lands it. */
async function endOf(graph: typeof DRIVE, onMain: boolean, pin: (sha: string) => object | "none" | "dead"): Promise<string> {
  const w = world({ ci: [], review: [] });
  git(w.root, "remote", "add", "origin", w.root);
  if (onMain) git(w.root, "update-ref", "refs/heads/main", git(w.root, "commit-tree", "feat^{tree}", "-p", "main", "-m", "the change, squashed"));
  w.reviews.push(pin(git(w.root, "rev-parse", "main")));
  const s = server(w);
  expect(await run(w, true, undefined, graph)).toBe("failed");
  return s.sent().at(-1).body as string;
}

const LANDED = "The change is on the default branch; nothing after this stage ran.";
const NOT_MERGED = "The change was not merged.";

describe("a run whose driver session lands the change", () => {
  test("stopped after the landing, it says the change is on the default branch", async () => {
    const end = await endOf(DRIVE, true, (sha) => ({ outcome: "merged", sha }));
    expect(end).toContain("stopped at Stuck");
    expect(end).toContain(LANDED);
    expect(end).not.toContain("not merged");
  }, 120_000);

  test("a driver that stopped is read from git: landed when main holds the change, else not merged", async () => {
    const stopped = () => ({ outcome: "stopped", why: "the lease was lost" });
    expect(await endOf(DRIVE, true, stopped)).toContain(LANDED);
    expect(await endOf(DRIVE, true, () => "none")).toContain(LANDED);
    expect(await endOf(DRIVE, false, stopped)).toContain(NOT_MERGED);
  }, 120_000);

  test("a proof run of a change main already holds landed nothing", async () => {
    // However its driver ends: with its outcome, stopped, with nothing pinned, or dead before a turn.
    for (const pin of [{ outcome: "proof", why: "it would land" }, { outcome: "stopped", why: "main stayed red" }, "none", "dead"] as const) {
      const end = await endOf(PROOF, true, () => pin);
      expect(end).toContain(NOT_MERGED);
      expect(end).not.toContain(LANDED);
    }
  }, 120_000);

  test("a review run of the same shape, on a branch main already holds, claims nothing", async () => {
    const end = await endOf(REVIEW, true, () => ({ verdict: "ship" }));
    expect(end).toContain("stopped at Stuck");
    expect(end).toContain(NOT_MERGED);
    expect(end).not.toContain(LANDED);
  }, 120_000);
});
