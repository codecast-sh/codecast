// The stages `cast flow run` names when a run starts are the ones the web's picker and run card show beside the flow:
// the same planner (shared contracts/flowStagePlan.ts) over the graph the web reads (shippedFlows.ts flowSnapshot).
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stagePathWords } from "@codecast/shared/contracts/flowStagePlan";
import { flowStagePath } from "./flowStagePath";
import { describeFlow } from "./workflow/flowPool";
import { shippedFlowsSnapshot } from "./workflow/shippedFlows";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./workflow/templates";

const shipped = (slug: string) => {
  const source = BUILTIN_WORKFLOW_TEMPLATES[slug];
  return { ...describeFlow(slug, source, "shipped", null), source };
};

describe("flowStagePath", () => {
  test("the library change flow reads as its stages, not every station its segments expand into", () => {
    expect(flowStagePath(shipped("change"))).toBe("PR → CI + Review → Merge → Deploy → Live");
  });

  test("in a repository that ships straight to main, the change flow reads as the direct path its runs take", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-path-"));
    const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", "-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf-8" });
    try {
      git(root, "init", "-q", "--bare", "-b", "main", "o.git");
      git(root, "clone", "-q", "o.git", "w");
      const w = path.join(root, "w");
      fs.mkdirSync(path.join(w, ".codecast"));
      fs.writeFileSync(path.join(w, ".codecast", "workspace.toml"), `[ship]\nmode = "direct"\n`);
      fs.writeFileSync(path.join(w, ".codecast", "line.toml"), `[line.commands]\ncheck = "true"\nship = "cast ship land"\n`);
      git(w, "add", "-A");
      git(w, "commit", "-qm", "direct");
      git(w, "push", "-q", "origin", "main");
      git(w, "remote", "set-head", "origin", "main");
      expect(flowStagePath(shipped("change"), w)).not.toContain("PR");
      expect(flowStagePath(shipped("change"), w)).toContain("Land");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the personal Ship folds its opening round into its first stage", () => {
    expect(flowStagePath(shipped("personal"))).toBe("Check + Review → Land → Deploy → Live");
  });

  test("every shipped flow reads as the web's picker reads its snapshot", () => {
    for (const snap of shippedFlowsSnapshot()) {
      const web = stagePathWords(snap as unknown as Parameters<typeof stagePathWords>[0], { personal: "own_results" in snap && snap.own_results === true });
      expect(`${snap.slug}: ${flowStagePath(shipped(snap.slug))}`).toBe(`${snap.slug}: ${web}`);
    }
  });

  test("a flow that does not parse names no stages", () => {
    const source = `digraph broken { graph [kind="line"] start [shape=Mdiamond] start -> nowhere }`;
    expect(flowStagePath({ ...describeFlow("broken", source, "repo", null), source })).toBeNull();
  });
});
