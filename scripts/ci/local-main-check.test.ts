import { describe, expect, test } from "bun:test";
import type { CiFailure } from "../../packages/shared/contracts/ciFailures";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, MAIN_RERUNS, MAX_MAIN_RUNS, newestJudged, blamedSession, failingLine, releaseBody, routedTo, runsSaid, sessionLive, tailOf, whose, type Deps, type MainCi, type OnMain } from "./local-main-check";

const MAIN = "aaaaaaaaa1111";
const FILE = "packages/cli/src/x.test.ts";
const fail = (file: string | null, job = "test-cli"): CiFailure => ({ job, test: "t", assertion: null, file, line: 1, excerpt: "" });
const ciFailing = (files: string[]): MainCi => ({ sha: "bbbbbbbbb2222", failing: new Set(files) });

describe("whose: main's CI first, then the file alone on main", () => {
  const table: Array<[string, MainCi | null, OnMain | undefined, "main" | "change" | "unknown", boolean]> = [
    ["main's CI fails it", ciFailing([FILE]), undefined, "main", false],
    ["main's CI passes it, fails on main here", ciFailing([]), "fail", "main", true],
    ["main's CI passes it, passes on main here", ciFailing([]), "pass", "change", false],
    ["main's CI passes it, fails here and passes a rerun", ciFailing([]), "flaky", "unknown", true],
    ["main's CI passes it, its run on main stopped", ciFailing([]), "stopped", "unknown", false],
    ["its run on main found no test at its path", ciFailing([]), "unrun", "unknown", false],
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
  test("a failure the pool passes at main's head is this machine's alone", () => {
    const atHead: MainCi = { sha: MAIN, failing: new Set() };
    const w = whose(FILE, atHead, "fail", MAIN);
    expect(w.poolSha).toBe(MAIN);
    expect(w.why).toContain(`only on this machine (all ${1 + MAIN_RERUNS} runs failed); main's pool CI passes it at the same commit`);
    expect(whose(FILE, atHead, "fail", MAIN, undefined, { runs: 3, failed: 2, stopped: 1 }).why).toContain("(2 of 3 runs failed and 1 was stopped before a verdict)");
  });
  test("a failure the pool passed only at an older commit may be a newer commit's, so it never claims machine-only", () => {
    const w = whose(FILE, ciFailing([]), "fail", MAIN);
    expect(w.poolSha).toBe("bbbbbbbbb2222");
    expect(w.why).not.toContain("only on this machine");
    expect(w.why).toContain("main's pool CI passed it at an older commit (bbbbbbbbb), so a commit since then or this machine fails it");
    expect(whose(FILE, null, "fail", MAIN).poolSha).toBeUndefined();
  });
  test("flaky names the host", () => expect(whose(FILE, ciFailing([]), "flaky", MAIN).why).toMatch(/^flaky on \S+: it failed alone on main aaaaaaaaa, then passed a rerun/));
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
  const out = { lines: [] as string[], ran: [] as string[][], reruns: [] as number[], told: [] as string[] };
  const d: Deps = {
    revList: () => [MAIN, "older"],
    ciShow: (sha) => (sha === MAIN && o.ci ? { sha, runs: [{ status: "completed", conclusion: o.ci.failing.size ? "failure" : "success", jobs: [{ failing: [...o.ci.failing].map((file) => ({ file })) }] }] } : null),
    runOnMain: async (files, _sha, reruns) => {
      out.ran.push(files);
      out.reruns.push(reruns);
      return { results: new Map(Object.entries(o.onMain ?? {}).filter(([f]) => files.includes(f))), problem: o.problem };
    },
    tell: (j) => out.told.push(j.file),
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

  test("the pool passed it: a failure here gets reruns; with no judged pool run it gets none", async () => {
    const pooled = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", pooled.d);
    expect(pooled.out.reruns).toEqual([MAIN_RERUNS]);
    const unjudged = deps({ onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", unjudged.d);
    expect(unjudged.out.reruns).toEqual([0]);
  });

  test("flaky here: carried, logged with the host, and the Release Captain hears it as a flake", async () => {
    const { d, out } = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "flaky" } });
    expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(0);
    expect(out.told).toEqual([FILE]);
    expect(out.lines.join("\n")).toContain(`${FILE}: flaky on `);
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

describe("what the Release Captain is told", () => {
  const load = { avg: [49.15, 57.2, 66.62], cores: 16 };
  test("pool judged an older commit: names a newer commit or this machine, never machine-only", () => {
    const body = releaseBody(whose(FILE, ciFailing([]), "fail", MAIN), MAIN, "ct-1", "mac-1", load, "boom");
    const [title, ...rest] = body.split("\n");
    expect(title).toBe(`Main aaaaaaaaa fails ${FILE} on mac-1; pool CI last passed it at an older commit, bbbbbbbbb`);
    expect(rest.join("\n")).toContain("So a commit since bbbbbbbbb broke it (red main), or something about this machine fails it.");
    expect(body).not.toContain("fails only on");
  });
  test("fails only on this machine: title, pool commit, load, and the last run's output", () => {
    const body = releaseBody(whose(FILE, { sha: MAIN, failing: new Set() }, "fail", MAIN), MAIN, "ct-1", "mac-1", load, "(fail) x > y\nerror: timed out");
    const [title, ...rest] = body.split("\n");
    expect(title).toBe(`${FILE} fails only on mac-1, pool CI passes it at aaaaaaaaa`);
    expect(rest.join("\n")).toContain(`all ${1 + MAIN_RERUNS} runs failed`);
    expect(rest.join("\n")).toContain("Load on mac-1: 49.1 / 57.2 / 66.6 (1, 5, 15 min) on 16 cores.");
    expect(body).toContain("while judging ct-1");
    expect(body).toContain("```\n(fail) x > y\nerror: timed out\n```");
  });
  test("a flake: its own title, how the runs went, and the quarantine rule", () => {
    const body = releaseBody(whose(FILE, ciFailing([]), "flaky", MAIN, undefined, { runs: 2, failed: 1, stopped: 0 }), MAIN, "ct-1", "mac-1", load, "boom");
    expect(body.split("\n")[0]).toBe(`${FILE} is flaky on mac-1: it failed alone on main aaaaaaaaa, then passed a rerun`);
    expect(body).toContain("1 of 2 runs failed and 1 passed, while main's pool CI passed it at bbbbbbbbb");
    expect(body).toContain("QUARANTINE.md");
    expect(body).toContain("A failing run's output:\n```\nboom\n```");
  });
  test("runsSaid", () => {
    expect(runsSaid({ runs: 3, failed: 3, stopped: 0 })).toBe("all 3 runs failed");
    expect(runsSaid({ runs: 3, failed: 2, stopped: 1 })).toBe("2 of 3 runs failed and 1 was stopped before a verdict");
    expect(runsSaid({ runs: 3, failed: 1, stopped: 1 })).toBe("1 of 3 runs failed, 1 was stopped before a verdict and 1 passed");
  });
  test("with no judged pool run it is told as main failing it", () => {
    const body = releaseBody(whose(FILE, null, "fail", MAIN), MAIN, undefined, "mac-1", load, "unused");
    expect(body.split("\n")[0]).toBe(`Main fails ${FILE} on mac-1: run alone on main aaaaaaaaa it failed, and main's own CI has not failed it.`);
    expect(body).not.toContain("unused");
  });
  test("tailOf keeps the last lines, and says when there is nothing to read", () => {
    const f = join(mkdtempSync(join(tmpdir(), "tail-")), "log");
    writeFileSync(f, Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n") + "\n");
    expect(tailOf(f, 3)).toBe("l47\nl48\nl49");
    expect(tailOf(undefined)).toBe("(no output kept)");
    expect(tailOf(join(f, "nope"))).toStartWith("(could not read");
  });
});

describe("finding a flake's owner", () => {
  test("failingLine reads the test file's frame, not another file's", () => {
    const out = "at x (/s/packages/cli/src/other.ts:9:1)\n      at <anonymous> (/tmp/w/packages/cli/src/x.test.ts:252:65)";
    expect(failingLine(FILE, out)).toBe(252);
    expect(failingLine(FILE, "no frames here")).toBeNull();
  });
  test("blamedSession reads the porcelain's codecast-session", () => {
    expect(blamedSession("abc 1 1 1\nauthor J\ncodecast-session jx7bvme\ncodecast-title t\n")).toBe("jx7bvme");
    expect(blamedSession("abc 1 1 1\nauthor J\n")).toBeNull();
  });
  test("sessionLive: working, waiting and dormant are live; done, idle, killed and unreadable are not", () => {
    const one = (o: object) => JSON.stringify({ sessions: [o] });
    for (const work_state of ["working", "needs_input", "dormant"]) expect(sessionLive(one({ work_state }))).toBe(true);
    for (const work_state of ["done", "idle"]) expect(sessionLive(one({ work_state }))).toBe(false);
    expect(sessionLive(one({ work_state: "working", killed: true }))).toBe(false);
    expect(sessionLive("No session jx7 that you can see.")).toBe(false);
  });
  test("routedTo: the role filed with, or null when the router filed nothing", () => {
    expect(routedTo(JSON.stringify({ owner: { handle: "evals", kind: "role" } }))).toBe("evals");
    expect(routedTo(JSON.stringify({ owner: null, choices: [{ handle: "evals" }] }))).toBeNull();
    expect(routedTo("not json")).toBeNull();
  });
});
