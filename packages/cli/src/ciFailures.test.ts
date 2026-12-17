import { describe, expect, test } from "bun:test";
import { classify, failureLines, failureReport, gitHistory, NO_HISTORY, testPath, unitKey, unitsOf, type CiJobRow, type CiRunRow, type History } from "./ciFailures";

// The CI-failure classifier (ct-113778): each red runner verdict under exactly one cause. Synthetic data only.

const T = "packages/web/lib/a.test.ts";
const OTHER = "packages/web/lib/b.ts";

/** Main as a list of commits, each with the files it touched; a landing sha off main names its base and files. */
function world(main: Array<[string, string[]]>, off: Record<string, { base: string; files: string[] }> = {}): History {
  const at = new Map(main.map(([s], i) => [s, i]));
  return {
    mainIndex: (s) => at.get(s) ?? null,
    baseOf: (s) => off[s]?.base ?? (at.has(s) ? main[at.get(s)! - 1]?.[0] ?? null : null),
    touched(from, to) {
      if (off[to]) return off[to]!.files;
      const a = at.get(from)!, b = at.get(to)!;
      return [...new Set(main.slice(a + 1, b + 1).flatMap(([, f]) => f))];
    },
  };
}

const job = (name: string, conclusion: string, failing: Array<{ file: string | null; test: string | null; excerpt?: string }> = []): CiJobRow =>
  ({ name, conclusion, counts: true, failing: failing.map((f) => ({ job: name, test: f.test, file: f.file, assertion: null, excerpt: f.excerpt ?? "" })) });
const green = (): CiJobRow[] => [job("test-web.1-4", "success"), job("verify", "success")];
const red = (file = T, test = "renders"): CiJobRow[] => [job("test-web.1-4", "failure", [{ file, test }]), job("verify", "failure", [{ file: null, test: null }])];
let clock = 0;
const run = (sha: string, jobs: CiJobRow[], o: Partial<CiRunRow> = {}): CiRunRow => ({
  sha, run_kind: "main", status: "completed", conclusion: jobs.some((j) => j.conclusion === "failure") ? "failure" : "success",
  started_at: ++clock * 1000, host: "ci-1", run_id: `r-${sha}`, landing: null, jobs, ...o,
});
const causeOf = (runs: CiRunRow[], h: History, sha: string, kind: "main" | "landing" = "main") => {
  const r = classify(runs, h).find((x) => x.sha === sha && x.run_kind === kind)!;
  return { cause: r.cause, why: r.units.map((u) => u.why).join("; ") };
};

describe("units", () => {
  test("a test is keyed by its repository path across shards; the aggregate verify job is a unit only when nothing else failed", () => {
    const r = run("a", [job("test-cli.2-4", "failure", [{ file: "src/x.test.ts", test: "t" }]), job("verify", "failure")]);
    expect(unitsOf(r).map((u) => [u.family, u.file])).toEqual([["test-cli", "packages/cli/src/x.test.ts"]]);
    expect(unitsOf(run("b", [job("verify", "failure")])).map((u) => u.family)).toEqual(["verify"]);
    expect(testPath("src/x.test.ts", "test-always")).toBe("src/x.test.ts");
    expect(testPath("packages/web/a.test.ts", "test-cli.1-4")).toBe("packages/web/a.test.ts");
  });

  test("a failure with no test parsed is keyed by its first error line, with the host's paths taken out", () => {
    const at = (shard: string) => unitKey("test-web", { job: "x", test: null, file: null, excerpt: `# Unhandled error\nSyntaxError: Export named 'x' not found in module '/home/ci/work/${shard}/a.ts'.` });
    expect(at("test-web.1-4")).toBe(at("test-web.3-4"));
    expect(at("test-web.1-4")).toContain("SyntaxError: Export named 'x' not found in module <path>");
  });
});

describe("causes", () => {
  test("infra: the run's verdict is infra", () => {
    const runs = [run("a", green()), run("b", [], { conclusion: "infra" })];
    expect(causeOf(runs, world([["a", []], ["b", []]]), "b").cause).toBe("infra");
  });

  test("own then main-red: a break that stays is the change's, and every run on top of it is main's", () => {
    const h = world([["a", []], ["b", [OTHER]], ["c", ["x"]], ["d", [OTHER]]]);
    const runs = [run("a", green()), run("b", red()), run("c", red()), run("d", green())];
    expect(causeOf(runs, h, "b")).toMatchObject({ cause: "own", why: "still failing at the next verdict c" });
    expect(causeOf(runs, h, "c")).toMatchObject({ cause: "main-red", why: "main already failed it at c".replace("c", "b") });
  });

  test("own: the change touched the failing test's file", () => {
    const runs = [run("a", green()), run("b", red())];
    expect(causeOf(runs, world([["a", []], ["b", [T]]]), "b")).toMatchObject({ cause: "own", why: "the change touched its file" });
  });

  test("flaky: red once, then green with no change to its file or to its package's files the change touched", () => {
    // c touches a hub file outside the test's package that b also touched: that is no fix.
    const h = world([["a", []], ["b", [OTHER, "packages/convex/convex/schema.ts"]], ["c", ["packages/convex/convex/schema.ts"]]]);
    const runs = [run("a", green()), run("b", red()), run("c", green())];
    expect(causeOf(runs, h, "b").cause).toBe("flaky");
  });

  test("own: fixed forward by the next commit touching the change's files in the test's package", () => {
    const h = world([["a", []], ["b", [OTHER]], ["c", [OTHER]]]);
    expect(causeOf([run("a", green()), run("b", red()), run("c", green())], h, "b")).toMatchObject({ cause: "own", why: "fixed forward by c" });
  });

  test("a whole-tree guard is fixed forward by a file anywhere the change touched", () => {
    const guard = (): CiJobRow[] => [job("test-always", "failure", [{ file: "packages/shared/ratchet/maxLines.ratchet.test.ts", test: "pins" }])];
    const h = world([["a", []], ["b", [OTHER]], ["c", [OTHER]]]);
    const runs = [run("a", [job("test-always", "success")]), run("b", guard()), run("c", [job("test-always", "success")])];
    expect(causeOf(runs, h, "b").cause).toBe("own");
  });

  test("a verdict whose job was skipped is passed over when finding the base and the next", () => {
    const skipped = (): CiJobRow[] => [job("test-web.1-4", "skipped")];
    const h = world([["a", []], ["b", ["x"]], ["c", [OTHER]], ["d", ["y"]], ["e", ["z"]]]);
    const runs = [run("a", red()), run("b", skipped()), run("c", red()), run("d", skipped()), run("e", green())];
    expect(causeOf(runs, h, "c").cause).toBe("main-red");
  });

  test("ambiguous: no later verdict yet, or no earlier one", () => {
    const h = world([["a", []], ["b", [OTHER]]]);
    expect(causeOf([run("a", green()), run("b", red())], h, "b")).toMatchObject({ cause: "ambiguous", why: "no later main verdict has run its job yet" });
    expect(causeOf([run("b", red())], h, "b")).toMatchObject({ cause: "ambiguous", why: "no earlier main verdict ran its job" });
  });

  test("flaky: the same commit's other run passed it", () => {
    const h = world([["a", []], ["b", [OTHER]]]);
    const runs = [run("a", green()), run("b", green(), { run_kind: "landing" }), run("b", red())];
    expect(causeOf(runs, h, "b")).toMatchObject({ cause: "flaky", why: "the same commit's landing run passed it" });
  });

  test("landing: main-red when its base was already red on the test, own when its base passed and no retry says otherwise", () => {
    const h = world([["a", []], ["b", ["x"]]], { L1: { base: "b", files: [OTHER] }, L2: { base: "a", files: [OTHER] } });
    const runs = [run("a", green()), run("b", red()), run("L1", red(), { run_kind: "landing", landing: "codecast/one" }), run("L2", red(), { run_kind: "landing", landing: "codecast/two" })];
    expect(causeOf(runs, h, "L1", "landing").cause).toBe("main-red");
    expect(causeOf(runs, h, "L2", "landing")).toMatchObject({ cause: "own", why: "its base passed it and no retry of the change says otherwise" });
  });

  test("landing: flaky when the same branch's retry passes with no change to the test's package", () => {
    const h = world([["a", []]], { L1: { base: "a", files: [OTHER] }, L2: { base: "a", files: [OTHER] } });
    const history: History = { ...h, touched: (from, to) => (from === "L1" && to === "L2" ? ["docs/x.md"] : h.touched(from, to)) };
    const runs = [run("a", green()), run("L1", red(), { run_kind: "landing", landing: "codecast/one" }), run("L2", green(), { run_kind: "landing", landing: "codecast/one" })];
    expect(causeOf(runs, history, "L1", "landing").cause).toBe("flaky");
  });

  test("a run is own if any unit is, else ambiguous, then main-red, flaky, infra", () => {
    const h = world([["a", []], ["b", [T]], ["c", []]]);
    const two = (): CiJobRow[] => [job("test-web.1-4", "failure", [{ file: T, test: "renders" }, { file: "packages/web/lib/c.test.ts", test: "other" }])];
    const r = classify([run("a", [job("test-web.1-4", "failure", [{ file: "packages/web/lib/c.test.ts", test: "other" }])]), run("b", two()), run("c", green())], h).find((x) => x.sha === "b")!;
    expect(r.units.map((u) => u.cause).sort()).toEqual(["main-red", "own"]);
    expect(r.cause).toBe("own");
  });

  test("without git, main is ordered by start time and a recovery is flaky with its files unknown", () => {
    const runs = [run("a", green()), run("b", red()), run("c", green())];
    expect(causeOf(runs, NO_HISTORY, "b")).toMatchObject({ cause: "flaky", why: "passed again at c with no change to its file (files unknown)" });
  });
});

describe("report", () => {
  test("counts runs and reds per kind in the window, and ranks only reds no change caused", () => {
    clock = 0;
    const h = world([["z", []], ["a", []], ["b", [OTHER]], ["c", ["docs/x"]], ["d", []], ["e", []]]);
    const runs = [run("z", red()), run("a", green()), run("b", red()), run("c", green()), run("d", red("packages/web/lib/d.test.ts", "d")), run("e", red("packages/web/lib/d.test.ts", "d"))];
    const rep = failureReport(runs, h, 2000);
    expect(rep.kinds.main).toMatchObject({ runs: 5, red: 3, by_cause: { own: 1, flaky: 1, "main-red": 1, infra: 0, ambiguous: 0 } });
    expect(rep.top_tests).toEqual([
      { name: `${T} › renders`, reds: 1, examples: [{ sha: "b", job: "test-web.1-4", cause: "flaky" }] },
      { name: `packages/web/lib/d.test.ts › d`, reds: 1, examples: [{ sha: "e", job: "test-web.1-4", cause: "main-red" }] },
    ]);
    expect(rep.top_jobs).toEqual([{ name: "test-web", reds: 2, examples: [{ sha: "b", job: "test-web.1-4", cause: "flaky" }, { sha: "e", job: "test-web.1-4", cause: "main-red" }] }]);
    const text = failureLines(rep, "acme/app").join("\n");
    expect(text).toContain("main     3/5 red (60%)");
    expect(text).toContain("own 1 (33%)  flaky 1 (33%)  main-red 1 (33%)");
  });
});

describe("gitHistory", () => {
  test("orders main from one log, unions the files of the commits between two of them, and asks git about a candidate off main", () => {
    const calls: string[][] = [];
    const git = (args: string[]) => {
      calls.push(args);
      if (args[0] === "log") return "\0a\n\nx.ts\n\0b\n\ny.ts\nz.ts\n\0c\n\nx.ts\n";
      if (args[0] === "merge-base") return "b\n";
      if (args[0] === "diff") return "w.ts\n";
      return null;
    };
    const h = gitHistory("origin/main", git, 0);
    expect([h.mainIndex("a"), h.mainIndex("c"), h.mainIndex("nope")]).toEqual([0, 2, null]);
    expect(h.touched("a", "c")!.sort()).toEqual(["x.ts", "y.ts", "z.ts"]);
    expect(h.baseOf("c")).toBe("b");
    expect(h.baseOf("L")).toBe("b");
    expect(h.touched("b", "L")).toEqual(["w.ts"]);
    h.touched("b", "L");
    expect(calls.filter((c) => c[0] === "diff")).toHaveLength(1);
  });
});
