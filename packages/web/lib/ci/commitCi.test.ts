import { describe, expect, test } from "bun:test";
import { agreement, commitCiHref, commitCiKey, duration, failures, githubCi, jobsInOrder, liveClock, otherRuns, ourVerdict, ourWords, runTone, type CommitCiRow, type CommitCiRun } from "./commitCi";

const job = (name: string, conclusion: string, extra: Partial<CommitCiRun["jobs"][number]> = {}) => ({ name, counts: true, conclusion, seconds: 60, failing: [], has_log: true, ...extra });
const run = (over: Partial<CommitCiRun>): CommitCiRun => ({
  name: "codecast-ci", kind: "runner", status: "completed", conclusion: "success", url: null, run_id: "castci-1", host: "codecast-ci-1", run_kind: "main", started_at: 1_000, updated_at: 2_000, jobs: [], ...over,
});
const gh = (over: Partial<CommitCiRun> = {}) => run({ name: "CI", kind: "workflow", host: null, run_kind: null, url: "https://github.com/o/r/actions/runs/1", ...over });
const row = (runs: CommitCiRun[]): CommitCiRow => ({ _id: "o/r@abc", repository: "o/r", sha: "abc", runs });

const ratchet = { job: "test-shared", test: "max lines ratchet > no new oversized file", assertion: "expect(received).toEqual(expected)", file: "packages/shared/ratchet/maxLines.ratchet.test.ts", line: 68, excerpt: "…" };

describe("commit CI", () => {
  test("a red run of ours beside GitHub's red agrees, and names its failing jobs and tests once each", () => {
    const ours = run({ conclusion: "failure", jobs: [job("code_paths", "success"), job("test-shared", "failure", { failing: [ratchet, ratchet] }), job("verify", "failure", { failing: [{ job: "verify", test: null, assertion: null, file: null, line: null, excerpt: "" }], note: "Require every check: failed" })] });
    const r = row([gh({ conclusion: "failure" }), ours, gh({ name: "Desktop (Windows)", conclusion: "success" })]);
    expect(ourVerdict(r)).toBe(ours);
    expect(githubCi(r)?.name).toBe("CI");
    expect(otherRuns(r).map((x) => x.name)).toEqual(["Desktop (Windows)"]);
    expect(agreement(ours, githubCi(r))).toBe("agree");
    expect(ourWords(ours)).toBe("failed · 2 jobs");
    expect(failures(ours).map((f) => f.failure.test ?? f.jobs[0].note)).toEqual([ratchet.test, "Require every check: failed"]);
    const both = run({ jobs: [job("test-always", "failure", { failing: [ratchet] }), job("test-shared", "failure", { failing: [ratchet] })] });
    expect(failures(both).map((f) => f.jobs.map((j) => j.name))).toEqual([["test-always", "test-shared"]]);
    expect(jobsInOrder(ours.jobs).map((j) => j.name)).toEqual(["test-shared", "verify", "code_paths"]);
  });

  test("a whole run answers for the commit over a newer partial one; a partial alone still shows", () => {
    const whole = run({ started_at: 1 });
    const partial = run({ name: "codecast-ci-darwin-partial", started_at: 9 });
    expect(ourVerdict(row([partial, whole]))).toBe(whole);
    expect(ourVerdict(row([partial]))).toBe(partial);
  });

  test("green ours against red GitHub disagrees; either still running is pending; an infra end judges nothing", () => {
    expect(agreement(run({}), gh({ conclusion: "failure" }))).toBe("disagree");
    expect(agreement(run({ status: "in_progress", conclusion: null }), gh({}))).toBe("pending");
    expect(agreement(run({ conclusion: "infra" }), gh({}))).toBe("unjudged");
    expect(agreement(run({}), null)).toBeNull();
    expect(runTone(gh({ conclusion: "cancelled" }))).toBe("stopped");
  });

  test("GitHub's CI is ci.yml's run by file when the row names it", () => {
    const r = row([gh({ name: "CI", path: ".github/workflows/other.yml" }), gh({ name: "Build", path: ".github/workflows/ci.yml" })]);
    expect(githubCi(r)?.name).toBe("Build");
  });

  test("a live run counts from its start and goes quiet past two missed reports", () => {
    const live = run({ status: "in_progress", conclusion: null, started_at: 0, updated_at: 0 });
    expect(liveClock(live, 5 * 60_000)).toMatchObject({ running: true, elapsed: 300_000, quiet: false });
    expect(liveClock(live, 10 * 60_000).quiet).toBe(true);
    expect(liveClock(run({}), 10 * 60_000).quiet).toBe(false);
  });

  test("durations, keys and addresses", () => {
    expect([duration(33), duration(118), duration(120), duration(3720)]).toEqual(["33s", "1m 58s", "2m", "1h 2m"]);
    expect(commitCiKey("Codecast-SH/codecast", "ABC")).toBe("codecast-sh/codecast@abc");
    expect(commitCiHref("o/r", "abc", { run: "codecast-ci", job: "test-cli.2-3" })).toBe("/ci/o/r/abc?run=codecast-ci&job=test-cli.2-3");
  });
});
