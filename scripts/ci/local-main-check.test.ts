import { describe, expect, test } from "bun:test";
import type { CiFailure } from "../../packages/shared/contracts/ciFailures";
import { check, MAX_MAIN_RUNS, newestJudged, whose, type Deps, type MainCi, type OnMain } from "./local-main-check";

const MAIN = "aaaaaaaaa1111";
const FILE = "packages/cli/src/x.test.ts";
const fail = (file: string | null, job = "test-cli"): CiFailure => ({ job, test: "t", assertion: null, file, line: 1, excerpt: "" });
const ciFailing = (files: string[]): MainCi => ({ sha: "bbbbbbbbb2222", failing: new Set(files) });

describe("whose: main's CI first, then the file alone on main", () => {
  const table: Array<[string, MainCi | null, OnMain | undefined, "main" | "change" | "unknown", boolean]> = [
    ["main's CI fails it", ciFailing([FILE]), undefined, "main", false],
    ["main's CI passes it, fails on main here", ciFailing([]), "fail", "main", true],
    ["main's CI passes it, passes on main here", ciFailing([]), "pass", "change", false],
    ["main's CI passes it, its run on main stopped", ciFailing([]), "stopped", "unknown", false],
    ["no judged main CI, fails on main here", null, "fail", "main", true],
    ["no judged main CI, passes on main here", null, "pass", "change", false],
    ["no judged main CI, its run on main stopped", null, "stopped", "unknown", false],
    ["main has no such file", null, "missing", "change", false],
    ["never run on main", null, undefined, "unknown", false],
  ];
  for (const [name, ci, onMain, expected, tell] of table) {
    test(name, () => {
      const w = whose(FILE, ci, onMain, MAIN);
      expect(w.whose).toBe(expected);
      expect(!!w.tell).toBe(tell);
    });
  }
  test("a pass names the main it passed on", () => expect(whose(FILE, null, "pass", MAIN).why).toBe("it passes on main aaaaaaaaa"));
});

describe("newestJudged", () => {
  const run = (conclusion: string, files: string[], status = "completed") => ({ status, conclusion, jobs: [{ failing: files.map((file) => ({ file })) }] });
  test("skips commits with no finished run and reads the newest that has one", () => {
    const shows = [
      { sha: "c3", runs: [] },
      { sha: "c2", runs: [run("superseded", []), run("failure", [FILE], "in_progress")] },
      { sha: "c1", runs: [run("failure", [FILE, "a.test.ts"]), run("success", [])] },
      { sha: "c0", runs: [run("failure", ["old.test.ts"])] },
    ];
    const ci = newestJudged(shows)!;
    expect(ci.sha).toBe("c1");
    expect([...ci.failing].sort()).toEqual([FILE, "a.test.ts"].sort());
  });
  test("a green newest run fails nothing, even when an older one did", () => {
    expect([...newestJudged([{ sha: "c1", runs: [run("success", [])] }, { sha: "c0", runs: [run("failure", [FILE])] }])!.failing]).toEqual([]);
  });
  test("none judged", () => expect(newestJudged([{ sha: "c1" }])).toBeNull());
});

function deps(o: { ci?: MainCi | null; onMain?: Record<string, OnMain>; problem?: string } = {}) {
  const out = { lines: [] as string[], ran: [] as string[][], told: [] as string[] };
  const d: Deps = {
    revList: () => [MAIN, "older"],
    ciShow: (sha) => (sha === MAIN && o.ci ? { sha, runs: [{ status: "completed", conclusion: o.ci.failing.size ? "failure" : "success", jobs: [{ failing: [...o.ci.failing].map((file) => ({ file })) }] }] } : null),
    runOnMain: async (files) => {
      out.ran.push(files);
      return { results: new Map(Object.entries(o.onMain ?? {}).filter(([f]) => files.includes(f))), problem: o.problem };
    },
    tellRelease: (j) => out.told.push(j.file),
    log: (line) => out.lines.push(line),
  };
  return { d, out };
}

describe("check: the last run's failures to an exit code", () => {
  test("a test that passes on main is the change's: red, naming the file and main", async () => {
    const { d, out } = deps({ onMain: { [FILE]: "pass" } });
    expect(await check({ green: false, failing: [fail(FILE)] }, "origin/main", d)).toBe(1);
    expect(out.lines.join("\n")).toContain(`${FILE}: this change's: it passes on main aaaaaaaaa`);
    expect(out.told).toEqual([]);
  });

  test("main's CI fails it: carried, and nothing runs on this machine", async () => {
    const { d, out } = deps({ ci: { sha: MAIN, failing: new Set([FILE]) } });
    expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(0);
    expect(out.ran).toEqual([]);
    expect(out.lines.join("\n")).toContain("main's own CI fails it too");
  });

  test("fails on main here: carried, and the Release Captain is told", async () => {
    const { d, out } = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "fail" } });
    expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(0);
    expect(out.told).toEqual([FILE]);
  });

  test("one file the change's and one main's: red", async () => {
    const other = "packages/web/y.test.ts";
    const { d } = deps({ ci: { sha: MAIN, failing: new Set([other]) }, onMain: { [FILE]: "pass" } });
    expect(await check({ failing: [fail(FILE), fail(other, "test-web")] }, "origin/main", d)).toBe(1);
  });

  test("no scratch on main: carried, saying why", async () => {
    const { d, out } = deps({ problem: "no scratch workspace could be made at main" });
    expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(0);
    expect(out.lines.join("\n")).toContain("not judged against main: no scratch workspace could be made at main");
  });

  test("lint, typecheck and a station step are carried, never run on main", async () => {
    const { d, out } = deps();
    const failing = [fail("packages/web/a.ts", "lint"), fail("packages/web/a.test.ts", "typecheck"), { ...fail(null, "ci-station"), test: "test-web" }];
    expect(await check({ failing }, "origin/main", d)).toBe(0);
    expect(out.ran).toEqual([]);
    expect(out.lines.slice(1)).toEqual([
      "  lint: not a test's failure, so it is not checked against main",
      "  typecheck: not a test's failure, so it is not checked against main",
      "  test-web: no verdict: not a test's failure, so it is not checked against main",
    ]);
  });

  test("a green last run is carried as already judged; a missing one as no verdict", async () => {
    for (const [last, says] of [[{ green: true, failing: [] }, "already judged this head"], [null, "left no verdict to check"]] as const) {
      const { d, out } = deps();
      expect(await check(last, "origin/main", d)).toBe(0);
      expect(out.ran).toEqual([]);
      expect(out.lines.join("\n")).toContain(says);
    }
  });

  test(`at most ${MAX_MAIN_RUNS} files run on main; the rest are not judged`, async () => {
    const files = Array.from({ length: MAX_MAIN_RUNS + 2 }, (_, i) => `packages/cli/f${i}.test.ts`);
    const { d, out } = deps({ onMain: Object.fromEntries(files.map((f) => [f, "fail" as OnMain])) });
    expect(await check({ failing: files.map((f) => fail(f)) }, "origin/main", d)).toBe(0);
    expect(out.ran[0]).toHaveLength(MAX_MAIN_RUNS);
    expect(out.lines.filter((l) => l.includes(`only ${MAX_MAIN_RUNS} files are run on main`))).toHaveLength(2);
  });
});
