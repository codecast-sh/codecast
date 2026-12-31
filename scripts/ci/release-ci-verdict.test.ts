import { describe, expect, test } from "bun:test";
import { chainVerdict, readChainVerdict, decidingRow, runnerRow, verdictProblem, verdictState, type VerdictRow } from "./release-ci-verdict.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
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

describe("verdictState: what the driver waits on before finalize (start at merge)", () => {
  test("a green verdict on the commit publishes", () => {
    expect(verdictState(green(A), A)).toBe("green");
  });
  test("a red one stops the release", () => {
    expect(verdictState({ ...green(A), conclusion: "failure" }, A)).toBe("red");
  });
  test("pending, no verdict yet, or a run that said nothing (cancelled, infra) is waited on", () => {
    expect(verdictState({ ...green(A), status: "in_progress", conclusion: null }, A)).toBe("waiting");
    expect(verdictState(null, A)).toBe("waiting");
    expect(verdictState({ ...green(A), conclusion: "cancelled" }, A)).toBe("waiting");
    expect(verdictState({ ...green(A), conclusion: "infra" }, A)).toBe("waiting");
  });
  test("GitHub's fallback run decides the same way once the runner is 10 minutes late", () => {
    const fallback: VerdictRow = { sha: A, kind: "workflow", name: "CI", path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", fallback: true };
    expect(verdictState(fallback, A)).toBe("red");
    expect(verdictState({ ...fallback, conclusion: "success" }, A)).toBe("green");
  });
});

describe("chainVerdict: a source the pool superseded is judged by the later main commits holding it", () => {
  const C = "c".repeat(40);
  const running = (sha: string): VerdictRow => ({ ...green(sha), status: "in_progress", conclusion: null });
  const red = (sha: string): VerdictRow => ({ ...green(sha), conclusion: "failure" });
  test("only starts the async descendant lookup if the source can use it", async () => {
    let reads = 0;
    const later = async () => {
      reads++;
      return [red(C), green(B)];
    };
    for (const own of [running(A), green(A), red(A)]) {
      expect(await readChainVerdict(A, own, later)).toEqual(chainVerdict(A, own, []));
    }
    expect(reads).toBe(0);
    for (const own of [null, { ...green(A), conclusion: "cancelled" }]) {
      expect(await readChainVerdict(A, own, later)).toEqual({ state: "green", row: green(B) });
    }
    expect(reads).toBe(2);
  });
  test("the source's own verdict decides when it has one", () => {
    expect(chainVerdict(A, green(A), [red(B)])).toEqual({ state: "green", row: green(A) });
    expect(chainVerdict(A, red(A), [green(B)])).toEqual({ state: "red", row: red(A) });
  });
  test("no verdict of its own (superseded): a green later commit holding it passes it, and the finalize gate agrees", () => {
    const out = chainVerdict(A, null, [running(C), green(B)]);
    expect(out).toEqual({ state: "green", row: green(B) });
    expect(verdictProblem(out.row, A, (a, d) => a === A && d === B)).toBeNull();
    // Green anywhere among them passes it, even under a newer red (the red came in later).
    expect(chainVerdict(A, null, [red(C), green(B)]).state).toBe("green");
  });
  test("red when the newest later run that said something is red; waiting while it runs or said nothing", () => {
    expect(chainVerdict(A, null, [red(C), running(B)])).toEqual({ state: "red", row: red(C) });
    expect(chainVerdict(A, null, [{ ...green(C), conclusion: "cancelled" }, red(B)])).toEqual({ state: "red", row: red(B) });
    expect(chainVerdict(A, null, [running(C), red(B)]).state).toBe("waiting");
    expect(chainVerdict(A, running(A), [null]).state).toBe("waiting");
    expect(chainVerdict(A, null, []).state).toBe("waiting");
  });
  test("while the source's own run is going, a green later commit does not pass it: that commit may fix what it broke", () => {
    expect(chainVerdict(A, running(A), [green(B)])).toEqual({ state: "waiting", row: running(A) });
    // Its run ended saying nothing (cancelled, superseded): the later commits decide.
    expect(chainVerdict(A, { ...green(A), conclusion: "cancelled" }, [green(B)])).toEqual({ state: "green", row: green(B) });
  });
});

describe("decidingRow: the release gate reads a commit as the server sends deploys (runnerOrFallback)", () => {
  const ghCi = (conclusion: string, started_at = 1_000): VerdictRow => ({ kind: "workflow", name: "CI", path: ".github/workflows/ci.yml", status: "completed", conclusion, run_id: "4973", started_at });
  const runner = (conclusion: string | null): VerdictRow => ({ kind: "runner", name: "codecast-ci", run_kind: "main", status: conclusion ? "completed" : "in_progress", conclusion, started_at: 2_000 });
  const at = (runs: VerdictRow[], now: number) => decidingRow({ sha: A, runs }, "codecast-ci", now);

  test("the runner's verdict decides while it has one, or within 10 minutes of the push", () => {
    expect(at([ghCi("success"), runner("failure")], 1_000 + 60 * 60_000)).toMatchObject({ kind: "runner", conclusion: "failure" });
    expect(at([ghCi("success"), runner(null)], 1_000 + 9 * 60_000)).toMatchObject({ kind: "runner", status: "in_progress" });
    expect(at([ghCi("success")], 1_000 + 9 * 60_000)).toBeNull();
  });

  test("past 10 minutes an unjudged commit takes GitHub's ci.yml run, which lets it publish when green", () => {
    const v = at([ghCi("success"), runner(null)], 1_000 + 11 * 60_000);
    expect(v).toMatchObject({ sha: A, kind: "workflow", fallback: true, conclusion: "success" });
    expect(verdictProblem(v, A, never)).toBeNull();
    expect(verdictProblem(at([ghCi("failure")], 1_000 + 11 * 60_000), A, never)).toContain("ended failure");
  });

  test("a GitHub row the fallback did not choose, or another workflow's run, never publishes", () => {
    expect(verdictProblem({ ...ghCi("success"), sha: A }, A, never)).toContain("not codecast's runner");
    expect(verdictProblem({ ...ghCi("success"), sha: A, fallback: true, path: ".github/workflows/cut-cli-release.yml" }, A, never)).toContain("not codecast's runner");
    expect(at([{ ...ghCi("success"), path: ".github/workflows/cut-cli-release.yml" }], 1_000 + 11 * 60_000)).toBeNull();
  });

  test("a passed landing run main took as its own (adoptLanding) is the runner's verdict, at once; no other landing run is", () => {
    const landing = (conclusion: string, main_verdict_at?: number): VerdictRow => ({ ...runner(conclusion), run_kind: "landing", ...(main_verdict_at ? { main_verdict_at } : {}) });
    const v = at([ghCi("failure"), landing("success", 3_000)], 1_000 + 60_000);
    expect(v).toMatchObject({ kind: "runner", run_kind: "landing", conclusion: "success" });
    expect(verdictProblem(v, A, never)).toBeNull();
    // Not taken by main, or not a pass: no verdict of the runner's, so the 10-minute fallback still applies.
    expect(at([ghCi("success"), landing("success")], 1_000 + 60_000)).toBeNull();
    expect(at([ghCi("success"), landing("failure", 3_000)], 1_000 + 11 * 60_000)).toMatchObject({ kind: "workflow", fallback: true });
  });
});
