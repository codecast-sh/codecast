// A line flow whose Land sends its findings back until a station runs out of rounds, run by the real runner on a real
// git branch (Union ct-97798, 2026-11-29). onefix names its card's Ship answer `shipped`, and the run's end read that
// station's name as a landing: it told the session the change was on the default branch while its pull request sat
// open behind prompt-guard and the review. Whether the change landed is git's to say, and the end names what the last
// round found, as the card on the task does. The harness is changeFlow.testkit.ts.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser";
import { git, run, server, useChangeFlowSandbox, world } from "./changeFlow.testkit";

useChangeFlowSandbox();

// Land as Union's land.cast ends a round of findings: the Brief's words carried on its Changes asked exit.
const LAND = `digraph land {
  graph [kind="segment", label="Land"]
  start [shape=Mdiamond]
  brief [label="Brief", shape=parallelogram, script="printf '## CI is red on ab12cd34ef (PR #7)\\\\n- prompt-guard failed: a sentence restates a parent\\\\n## The review asked for changes\\\\n- medium a.txt:1 the proof is not in the PR body\\\\n'"]
  merge [label="Merge", shape=parallelogram, script="true"]
  landed [shape=Msquare, label="Merged"]
  changes [shape=Msquare, label="Changes asked", stop="CI or the review found something:\\n$brief.output"]
  start -> brief
  brief -> merge [condition="brief.exit_code = 10"]
  brief -> changes
  merge -> landed
}`;

// onefix's shape after its card: Ship, then Land, whose findings go back to Build until Landing found runs out.
const FIX = parseWorkflowSource(`digraph fix {
  graph [label="Union fix"]
  start [shape=Mdiamond]
  shipped [label="Ship", shape=parallelogram, script="true"]
  land [flow="land"]
  on_main [label="On main", shape=parallelogram, script="true"]
  findings [label="Landing found", shape=parallelogram, max_visits=2, script="printf '%s\\\\n' \\"$land__brief.output\\""]
  build [label="Build", shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> shipped
  shipped -> land
  land -> on_main
  land -> findings [condition="outcome = failure and land.exit = changes", label="CI or review findings"]
  findings -> build
  build -> land
  on_main -> exit
}`, undefined, { resolveFlow: (slug) => (slug === "land" ? { src: LAND } : null) });

/** A world whose origin is the repository itself, so git can read whether the change is on its main. */
function withOrigin() {
  const w = world({ ci: [], review: [] });
  git(w.root, "remote", "add", "origin", w.root);
  return w;
}

describe("a line flow out of Land's rounds", () => {
  test("its end says the change was not merged, past a Ship answer named shipped, and what the last round found", async () => {
    const w = withOrigin();
    const s = server(w);
    expect(await run(w, true, undefined, FIX)).toBe("failed");
    const end = s.sent().at(-1).body as string;
    expect(end).toStartWith("The Union fix run on ct-9 stopped at Landing found: it ran 2 times, the most this flow allows, and Changes asked sent the last round back. The change was not merged.");
    expect(end).not.toContain("on the default branch");
    expect(end).not.toContain("max_visits");
    expect(end).toContain("**Changes asked**\n\nCI or the review found something:\n## CI is red on ab12cd34ef (PR #7)\n- prompt-guard failed: a sentence restates a parent\n## The review asked for changes\n- medium a.txt:1 the proof is not in the PR body");
    // The task's card carries the same words, where it put the station's name over nothing.
    const blocker = s.comments().find((c) => c.comment_type === "blocker")?.text as string;
    expect(blocker).toContain("**Landing found ran 2 times, the most this flow allows, and Changes asked sent the last round back.** The task is parked in review as blocked.\n\n**Changes asked**\n\nCI or the review found something:\n## CI is red on ab12cd34ef (PR #7)");
    expect(blocker).not.toContain('{"exit"');
  }, 120_000);

  test("a change someone put on main while the rounds ran reads as landed", async () => {
    const w = withOrigin();
    git(w.root, "update-ref", "refs/heads/main", "refs/heads/feat");
    const s = server(w);
    expect(await run(w, true, undefined, FIX)).toBe("failed");
    const end = s.sent().at(-1).body as string;
    expect(end).toContain("The change is on the default branch; nothing after this stage ran.");
    expect(end).not.toContain("was not merged");
  }, 120_000);
});
