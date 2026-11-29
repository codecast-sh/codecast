import { describe, expect, test } from "bun:test";
import { pickSource, runnerRow, verdictProblem, type VerdictRow } from "./release-ci-verdict.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const green = (sha: string): VerdictRow => ({ sha, kind: "runner", name: "codecast-ci", run_kind: "main", status: "completed", conclusion: "success", run_id: "castci-x", host: "ci-1" });
const never = () => false;

describe("verdictProblem: what lets a source commit publish", () => {
  test("a finished green runner verdict on the commit itself passes", () => {
    expect(verdictProblem(green(A), A, never)).toBeNull();
  });

  test("a green verdict on a later main commit passes only when it holds the source", () => {
    expect(verdictProblem(green(B), A, (anc, desc) => anc === A && desc === B)).toBeNull();
    expect(verdictProblem(green(B), A, never)).toContain("does not hold");
  });

  test("red, infra, running and missing verdicts all refuse", () => {
    expect(verdictProblem({ ...green(A), conclusion: "failure" }, A, never)).toContain("ended failure");
    expect(verdictProblem({ ...green(A), conclusion: "infra" }, A, never)).toContain("ended infra");
    expect(verdictProblem({ ...green(A), status: "in_progress" }, A, never)).toContain("still in_progress");
    expect(verdictProblem(null, A, never)).toContain("no codecast CI verdict");
  });

  test("GitHub's rows, another runner's name and a landing run are not codecast's main verdict", () => {
    expect(verdictProblem({ ...green(A), kind: "workflow" }, A, never)).toContain("not codecast's runner");
    expect(verdictProblem({ ...green(A), name: "codecast-ci-darwin" }, A, never)).toContain("not codecast-ci's");
    expect(verdictProblem({ ...green(A), run_kind: "landing" }, A, never)).toContain("not a push to main");
  });
});

describe("runnerRow: the row a commit's `cast ci show` offers", () => {
  test("prefers a green runner row over a later red rerun and ignores GitHub's rows", () => {
    const show = { sha: A, runs: [{ kind: "workflow", name: "CI", status: "completed", conclusion: "success" }, { ...green(A), sha: undefined }, { ...green(A), sha: undefined, conclusion: "failure" }] };
    expect(runnerRow(show)?.conclusion).toBe("success");
    expect(runnerRow(show)?.sha).toBe(A);
  });
  test("no runner row is no verdict", () => {
    expect(runnerRow({ sha: A, runs: [{ kind: "workflow", name: "CI" }] })).toBeNull();
  });
});

describe("pickSource: which commit a release cuts", () => {
  const verdicts: Record<string, VerdictRow | null> = { [A]: null, [B]: green(B), [C]: green(C) };
  test("the newest green commit after the last bump", () => {
    const picked = pickSource([{ sha: A, version: "1.0.1" }, { sha: B, version: "1.0.1" }, { sha: C, version: "1.0.1" }], "1.0.1", (s) => verdicts[s]!, () => true);
    expect(picked?.source).toBe(B);
  });
  test("never past the last version bump", () => {
    expect(pickSource([{ sha: A, version: "1.0.1" }, { sha: B, version: "1.0.0" }], "1.0.1", (s) => verdicts[s]!, () => true)).toBeNull();
  });
  test("never a commit that lacks the deploy's commit", () => {
    expect(pickSource([{ sha: A, version: "1.0.1" }, { sha: B, version: "1.0.1" }], "1.0.1", (s) => verdicts[s]!, (s) => s === A)).toBeNull();
  });
});
