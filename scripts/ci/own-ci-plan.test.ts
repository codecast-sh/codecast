// codecast's own runner plans codecast's ci.yml the way GitHub runs it: for a push to main and for a pull request,
// the same job runners (by GitHub's job names) start and the same are skipped. code_paths' outputs are what its
// classifier prints for the diff, which is what the runner gets by running the code_paths job itself.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCiConfig } from "../../packages/shared/contracts/ciConfig";
import { planCommit } from "../../packages/shared/contracts/ciPlan";
import type { RunFacts, Workflow } from "../../packages/shared/contracts/ciWorkflow";
import { classifyChangedPaths, computerScope, injectionScope } from "./changed-path-scope";

const ROOT = join(import.meta.dir, "..", "..");
const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")) as Workflow;
const parsed = parseCiConfig(Bun.TOML.parse(readFileSync(join(ROOT, ".codecast/ci.toml"), "utf8")));
if ("problems" in parsed) throw new Error(parsed.problems.join("; "));
const config = parsed.config;

/** code_paths' outputs for a diff, as its three classifier steps print them. */
export function codePathsOutputs(changed: string[]): Record<string, string> {
  const flags = { ...classifyChangedPaths(changed).flags, run_test_computer: computerScope(changed), run_test_injection: injectionScope(changed) };
  return Object.fromEntries(Object.entries(flags).map(([k, v]) => [k, v ? "true" : "false"]));
}

const facts = (event: "push" | "pull_request"): RunFacts => ({
  event,
  repository: "codecast-sh/codecast",
  sha: "f".repeat(40),
  branch: "main",
  ...(event === "push" ? { before: "e".repeat(40) } : { pullRequest: { baseSha: "e".repeat(40), headSha: "f".repeat(40), baseRef: "main", headRef: "x" } }),
});

function started(event: "push" | "pull_request", changed: string[]) {
  const plan = planCommit(workflow, config, facts(event), { changed, resolve: (job) => (job === "code_paths" ? { outputs: codePathsOutputs(changed) } : {}) });
  return { plan, names: plan.jobs.flatMap((j) => j.runs.map((r) => r.name)) };
}

describe("codecast's ci.yml, planned as GitHub runs it", () => {
  test("a web-only push: the ungated jobs, what web gates (convex and mobile tests read web files) and verify", () => {
    const { names } = started("push", ["packages/web/components/Foo.tsx"]);
    expect(names).toEqual([
      "classify changed paths",
      "ci workflow contract",
      "guard, ratchet and cross-package tests",
      "test-web (1/2)",
      "test-web (2/2)",
      "test-convex (1/1)",
      "build",
      "typecheck (web)",
      "typecheck (cli evals ci-scripts)",
      "typecheck (mobile convex sim playground)",
      "test-mobile",
      "lint",
      "verify",
    ]);
    // A pull request spreads the same work wider: three typecheck jobs and four web shards.
    const pr = started("pull_request", ["packages/web/components/Foo.tsx"]).names;
    expect(pr.filter((n) => n.startsWith("typecheck"))).toEqual(["typecheck (web)", "typecheck (cli evals ci-scripts)", "typecheck (mobile convex sim playground)"]);
    expect(pr.filter((n) => n.startsWith("test-web"))).toEqual(["test-web (1/4)", "test-web (2/4)", "test-web (3/4)", "test-web (4/4)"]);
  });

  test("a cli push runs the cli matrix and the advisory macOS lane, which does not count; a pull request leaves macOS out", () => {
    const push = started("push", ["packages/cli/src/daemon.ts"]);
    expect(push.names).toContain("test-cli (e2e)");
    expect(push.names).toContain("cast computer + macOS-only cli tests (macOS, advisory)");
    const mac = push.plan.jobs.find((j) => j.job === "computer-macos")!.runs[0]!;
    expect(mac).toMatchObject({ os: "darwin", counts: false });
    const pr = started("pull_request", ["packages/cli/src/daemon.ts"]);
    expect(pr.names).not.toContain("cast computer + macOS-only cli tests (macOS, advisory)");
    expect(pr.names.filter((n) => n.startsWith("test-cli"))).toEqual(["test-cli (1/3)", "test-cli (2/3)", "test-cli (3/3)", "test-cli (e2e)"]);
  });

  test("an infra-only change skips every gated job, yet verify still runs (if: always())", () => {
    for (const event of ["push", "pull_request"] as const) {
      const { plan, names } = started(event, ["infra/artifact-edge/worker.js"]);
      expect(names).toEqual(["classify changed paths", "ci workflow contract", "guard, ratchet and cross-package tests", "verify"]);
      expect(plan.jobs.filter((j) => !j.starts).map((j) => j.job)).toEqual(["test-web", "test-convex", "build", "typecheck", "test-cli", "test-platform", "test-electron", "test-mobile", "test-shared", "lint", "computer-macos"]);
    }
  });

  test("an unclassified path (or an empty diff) runs every job, as the classifier fails closed", () => {
    const { names } = started("push", ["somewhere-new/file.txt"]);
    for (const job of ["build", "lint", "test-convex (1/1)", "test-platform", "test-shared", "test-mobile", "test-electron", "verify"]) expect(names).toContain(job);
    expect(started("push", []).names).toEqual(names);
  });

  test("every runner it starts has an OS this pool runs: linux, and darwin for the macOS lane", () => {
    const { plan } = started("push", ["somewhere-new/file.txt"]);
    const oses = new Set(plan.jobs.flatMap((j) => j.runs.map((r) => r.os)));
    expect([...oses].sort()).toEqual(["darwin", "linux"]);
    expect(plan.jobs.flatMap((j) => j.runs).filter((r) => !r.counts).map((r) => r.job)).toEqual(["computer-macos"]);
  });

  test("both events trigger it; another branch's push does not", () => {
    expect(started("push", ["README.md"]).plan.triggers).toBe(true);
    expect(planCommit(workflow, config, { ...facts("push"), branch: "dev" }, { changed: ["README.md"] }).triggers).toBe(false);
  });
});
