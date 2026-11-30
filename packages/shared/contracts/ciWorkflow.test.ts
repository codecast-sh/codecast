import { describe, expect, test } from "bun:test";
import { condition, dispatchInputs, evaluate, expandMatrix, ExprError, foldResults, globRegex, interpolate, jobStarts, planWorkflow, resolveValue, workflowTriggers, type ExprContext, type Workflow } from "./ciWorkflow";

const ctx: ExprContext = {
  github: { event_name: "push", ref: "refs/heads/main", event: { before: "abc" } },
  matrix: { shard: 2, part: "e2e" },
  needs: { code_paths: { result: "success", outputs: { run_web: "true", run_cli: "false" } }, a: { result: "skipped" }, b: { result: "success" } },
  env: {},
};

describe("expressions, as GitHub evaluates them", () => {
  test.each([
    ["github.event_name == 'push'", true],
    ["github.event_name == 'PUSH'", true],
    ["github.event_name != 'pull_request' && matrix.shard == 2", true],
    ["matrix.shard == '2'", true],
    ["needs.code_paths.outputs.run_cli == 'true'", false],
    ["needs.code_paths.outputs.missing == 'true'", false],
    ["!(matrix.part == 'e2e')", false],
    ["contains(github.ref, 'main')", true],
    ["startsWith(github.ref, 'refs/heads/')", true],
    ["contains(needs.*.result, 'skipped')", true],
    ["format('{0}-{1}', matrix.part, matrix.shard) == 'e2e-2'", true],
    ["github.event.pull_request.number || 'main'", "main"],
    ["matrix['part']", "e2e"],
  ])("%s", (expr, want) => expect(evaluate(expr, ctx)).toBe(want));

  test("an `if:` without a status function needs success() too; always() and failure() read the job's state", () => {
    expect(condition("matrix.shard == 2", ctx)).toBe(true);
    expect(condition("matrix.shard == 2", { ...ctx, status: { failed: true, cancelled: false } })).toBe(false);
    expect(condition("always() && matrix.shard == 2", { ...ctx, status: { failed: true, cancelled: false } })).toBe(true);
    expect(condition("${{ !cancelled() }}", { ...ctx, status: { failed: true, cancelled: false } })).toBe(true);
    expect(condition("failure()", { ...ctx, status: { failed: true, cancelled: false } })).toBe(true);
    expect(condition(undefined, ctx)).toBe(true);
    expect(condition(false, ctx)).toBe(false);
  });

  test("text is filled in; a whole expression keeps its type", () => {
    expect(interpolate("shard ${{ matrix.shard }}/4 of ${{ github.event_name }}", ctx)).toBe("shard 2/4 of push");
    expect(resolveValue("${{ matrix.shard == 2 }}", ctx)).toBe(true);
    expect(resolveValue("${{ fromJSON('[1,2]') }}", ctx)).toEqual([1, 2]);
  });

  test("what it cannot evaluate throws rather than guess", () => {
    expect(() => evaluate("hashFiles('bun.lock')", ctx)).toThrow(ExprError);
    expect(() => evaluate("nosuch.thing", ctx)).toThrow(ExprError);
  });
});

describe("matrices", () => {
  test("a product of lists, less exclude, with include extending or adding rows", () => {
    expect(expandMatrix({ os: ["a", "b"], n: [1, 2], exclude: [{ os: "b", n: 2 }], include: [{ os: "a", extra: "x" }, { os: "c", n: 9 }] })).toEqual([
      { os: "a", n: 1, extra: "x" },
      { os: "a", n: 2, extra: "x" },
      { os: "b", n: 1 },
      { os: "c", n: 9 },
    ]);
  });
  test("include alone is one row per entry; none is one runner", () => {
    expect(expandMatrix({ include: [{ k: "a" }, { k: "b" }] })).toEqual([{ k: "a" }, { k: "b" }]);
    expect(expandMatrix(undefined)).toEqual([{}]);
  });
  test("a key, include or the whole matrix may be an expression, read against the run's context", () => {
    const pick = (push: string, pr: string) => `\${{ fromJSON(github.event_name == 'push' && '${push}' || '${pr}') }}`;
    const pr: ExprContext = { github: { event_name: "pull_request" } };
    const push: ExprContext = { github: { event_name: "push" } };
    expect(expandMatrix({ n: pick("[1]", "[1,2]") }, pr)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(expandMatrix({ n: pick("[1]", "[1,2]") }, push)).toEqual([{ n: 1 }]);
    expect(expandMatrix({ include: pick('[{"k":"all"}]', '[{"k":"a"},{"k":"b"}]') }, pr)).toEqual([{ k: "a" }, { k: "b" }]);
    expect(expandMatrix("${{ fromJSON('{\"n\":[1,2]}') }}", pr)).toEqual([{ n: 1 }, { n: 2 }]);
  });
  test("a value it cannot read as a list fails as an expression error, naming the key", () => {
    // A job output the context does not hold, and one that is not JSON, are both unreadable here.
    expect(() => expandMatrix({ n: "${{ fromJSON(needs.a.outputs.list) }}" }, {})).toThrow(ExprError);
    expect(() => expandMatrix({ n: "${{ fromJSON(needs.a.outputs.list) }}" }, { needs: { a: { result: "success", outputs: {} } } })).toThrow(ExprError);
    expect(() => expandMatrix({ n: "1/4" })).toThrow("matrix n must be a list");
  });
});

describe("on: filters", () => {
  const wf: Workflow = { on: { push: { branches: ["main"], paths: ["app/**", ".github/workflows/**", "!app/docs/**"] }, pull_request: { branches: ["main"] } }, jobs: {} };
  test("branches and paths, with negation, as GitHub reads them", () => {
    expect(workflowTriggers(wf, "push", { branch: "main", changed: ["app/backend/x.ts"] }).runs).toBe(true);
    expect(workflowTriggers(wf, "push", { branch: "main", changed: ["README.md"] }).runs).toBe(false);
    expect(workflowTriggers(wf, "push", { branch: "main", changed: ["app/docs/a.md"] }).runs).toBe(false);
    expect(workflowTriggers(wf, "push", { branch: "dev", changed: ["app/x"] }).runs).toBe(false);
    expect(workflowTriggers(wf, "push", { branch: "main", changed: null }).runs).toBe(true);
    expect(workflowTriggers(wf, "pull_request", { branch: "main", changed: ["README.md"] }).runs).toBe(true);
  });
  test("globs", () => {
    expect(globRegex("a/**/b.ts").test("a/b.ts")).toBe(true);
    expect(globRegex("a/**/b.ts").test("a/x/y/b.ts")).toBe(true);
    expect(globRegex("a/*.ts").test("a/x/b.ts")).toBe(false);
  });
});

describe("the job graph", () => {
  const wf: Workflow = {
    jobs: {
      gate: { "runs-on": "ubuntu-latest", outputs: { go: "${{ steps.s.outputs.go }}" } },
      work: { needs: "gate", if: "needs.gate.outputs.go == 'true'", "runs-on": "ubuntu-latest", strategy: { matrix: { shard: [1, 2] } }, name: "work (${{ matrix.shard }}/2)" },
      after: { needs: ["work"], "runs-on": "ubuntu-latest" },
      mac: { needs: "gate", "runs-on": "macos-15", "continue-on-error": true },
      verify: { needs: ["gate", "work", "after"], if: "always()", "runs-on": "ubuntu-latest" },
    },
  };
  const facts = { event: "push" as const, repository: "o/r", sha: "s", branch: "main" };
  test("a skipped need skips what depends on it, unless its if: says always()", () => {
    const plan = planWorkflow(wf, facts, (job) => (job === "gate" ? { outputs: { go: "false" } } : {}));
    expect(plan.map((p) => [p.job, p.starts])).toEqual([["gate", true], ["work", false], ["after", false], ["mac", true], ["verify", true]]);
  });
  test("matrix runners carry GitHub's names, their OS and whether they count", () => {
    const plan = planWorkflow(wf, facts, (job) => (job === "gate" ? { outputs: { go: "true" } } : {}));
    expect(plan.find((p) => p.job === "work")!.runs.map((r) => r.name)).toEqual(["work (1/2)", "work (2/2)"]);
    expect(plan.find((p) => p.job === "mac")!.runs[0]).toMatchObject({ os: "darwin", counts: false });
  });
  test("a failed need fails success() for everything after it", () => {
    const state = { gate: { result: "success" as const, outputs: { go: "true" } }, work: { result: "failure" as const, outputs: {} } };
    expect(jobStarts(wf, "after", state, {})).toBe(false);
    expect(jobStarts(wf, "verify", { ...state, after: { result: "skipped", outputs: {} } }, {})).toBe(true);
    expect(foldResults(["success", "failure"])).toBe("failure");
    expect(foldResults(["skipped", "skipped"])).toBe("skipped");
  });
});

describe("dispatchInputs", () => {
  const wf = { on: { workflow_dispatch: { inputs: { dry_run: { type: "boolean", default: false }, version: { type: "string", required: true }, lane: { type: "choice", options: ["a", "b"], default: "a" } } } }, jobs: {} } as any;
  test("given values, defaults, and booleans as booleans", () => {
    expect(dispatchInputs(wf, { version: "1.2.3" })).toEqual({ inputs: { dry_run: false, version: "1.2.3", lane: "a" } });
    expect(dispatchInputs(wf, { version: "1", dry_run: "true", lane: "b" })).toEqual({ inputs: { dry_run: true, version: "1", lane: "b" } });
  });
  test("refuses what GitHub refuses", () => {
    expect(dispatchInputs(wf, {})).toEqual({ problem: "input version is required" });
    expect(dispatchInputs(wf, { version: "1", extra: "x" })).toEqual({ problem: "the workflow declares no input extra" });
    expect(dispatchInputs(wf, { version: "1", dry_run: "yes" })).toEqual({ problem: 'input dry_run is a boolean, not "yes"' });
    expect(dispatchInputs(wf, { version: "1", lane: "c" })).toEqual({ problem: "input lane must be one of a, b" });
    expect(dispatchInputs({ on: { push: {} }, jobs: {} } as any, {})).toEqual({ problem: "the workflow has no on.workflow_dispatch" });
  });
});
