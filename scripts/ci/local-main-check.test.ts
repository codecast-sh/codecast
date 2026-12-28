import { describe, expect, test } from "bun:test";
import type { CiFailure } from "../../packages/shared/contracts/ciFailures";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check, type Settled, heldForLoad, MAIN_RERUNS, OVERLOAD_PER_CORE, MAX_MAIN_RUNS, newestJudged, blamedSession, failingLine, releaseBody, routedTo, runAlone, runsSaid, sessionLive, tailOf, whose, type Deps, type MainCi, type OnMain, type Tally } from "./local-main-check";
import type { Alone } from "./local-flaky";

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
  test("a failure the pool has not judged at main's head is told as unjudged, never machine-only", () => {
    const w = whose(FILE, ciFailing([]), "fail", MAIN);
    expect(w).toMatchObject({ whose: "main", tell: true, unjudged: true, poolSha: "bbbbbbbbb2222" });
    expect(w.why).not.toContain("only on this machine");
    expect(w.why).toContain("main's pool CI has not judged that commit yet, and passed the file at bbbbbbbbb");
    const none = whose(FILE, null, "fail", MAIN);
    expect(none).toMatchObject({ tell: true, unjudged: true, poolSha: undefined });
    expect(none.why).toEndWith("main's pool CI has not judged that commit yet");
  });
  test("the pool's verdict on the head, read after the runs, wins over the older one", () => {
    const red = whose(FILE, ciFailing([]), "fail", MAIN, undefined, undefined, { sha: MAIN, failing: new Set([FILE]) });
    expect(red).toMatchObject({ whose: "main" });
    expect(red.tell).toBeFalsy();
    expect(red.why).toContain("main's own CI fails it at that commit");
    const green = whose(FILE, ciFailing([]), "fail", MAIN, undefined, undefined, { sha: MAIN, failing: new Set() });
    expect(green).toMatchObject({ tell: true, poolSha: MAIN });
    expect(green.unjudged).toBeFalsy();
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

/** `judgedAfterRuns`: pool CI's verdict on main's head, there only once the runs on main have gone. */
function deps(o: { ci?: MainCi | null; judgedAfterRuns?: MainCi; onMain?: Record<string, OnMain>; tallies?: Record<string, Tally>; problem?: string } = {}) {
  const out = { lines: [] as string[], ran: [] as string[][], reruns: [] as number[], told: [] as string[], toldAs: [] as { file: string; unjudged: boolean; poolSha?: string }[] };
  let pool = o.ci?.sha === MAIN ? o.ci : undefined;
  const show = (c: MainCi) => ({ sha: c.sha, runs: [{ status: "completed", conclusion: c.failing.size ? "failure" : "success", jobs: [{ failing: [...c.failing].map((file) => ({ file })) }] }] });
  const d: Deps = {
    revList: () => [MAIN, o.ci && o.ci.sha !== MAIN ? o.ci.sha : "older"],
    ciShow: (sha) => (sha === MAIN && pool ? show(pool) : sha === o.ci?.sha && o.ci ? show(o.ci) : null),
    runOnMain: async (files, _sha, reruns) => {
      out.ran.push(files);
      out.reruns.push(reruns);
      if (o.judgedAfterRuns) pool = o.judgedAfterRuns;
      return { results: new Map(Object.entries(o.onMain ?? {}).filter(([f]) => files.includes(f))), tallies: o.tallies && new Map(Object.entries(o.tallies)), problem: o.problem };
    },
    tell: (j) => {
      out.told.push(j.file);
      out.toldAs.push({ file: j.file, unjudged: !!j.unjudged, poolSha: j.poolSha });
    },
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

  test("a failure here always gets reruns, whether or not the pool has judged main", async () => {
    const pooled = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", pooled.d);
    expect(pooled.out.reruns).toEqual([MAIN_RERUNS]);
    const unjudged = deps({ onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", unjudged.d);
    expect(unjudged.out.reruns).toEqual([MAIN_RERUNS]);
  });

  test("pool CI judges main red while the runs go: nothing is filed, main's CI reports it", async () => {
    const { d, out } = deps({ judgedAfterRuns: { sha: MAIN, failing: new Set([FILE]) }, onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", d);
    expect(out.ran).toEqual([[FILE]]);
    expect(out.told).toEqual([]);
    expect(out.lines.join("\n")).toContain("main's own CI fails it at that commit");
  });
  test("pool CI judges main green while the runs go: filed as this machine's alone", async () => {
    const { d, out } = deps({ judgedAfterRuns: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", d);
    expect(out.toldAs).toEqual([{ file: FILE, unjudged: false, poolSha: MAIN }]);
  });
  test("pool CI still has not judged main after the runs: filed at lower urgency", async () => {
    const { d, out } = deps({ ci: ciFailing([]), onMain: { [FILE]: "fail" } });
    await check({ failing: [fail(FILE)] }, "origin/main", d);
    expect(out.toldAs).toEqual([{ file: FILE, unjudged: true, poolSha: "bbbbbbbbb2222" }]);
  });
  test("a flake is still told as a flake when the pool has judged nothing", async () => {
    const { d, out } = deps({ onMain: { [FILE]: "flaky" } });
    await check({ failing: [fail(FILE)] }, "origin/main", d);
    expect(out.told).toEqual([FILE]);
    expect(out.lines.join("\n")).toContain(`${FILE}: flaky on `);
  });

  test("flaky here: carried, logged with the host, and the Release Captain hears it as a flake", async () => {
    const { d, out } = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: "flaky" } });
    expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(0);
    expect(out.told).toEqual([FILE]);
    expect(out.lines.join("\n")).toContain(`${FILE}: flaky on `);
  });

  test("a failure only this machine shows, at a load past OVERLOAD_PER_CORE, is logged and not filed; below it, filed", async () => {
    const loaded = (loadPerCore: number) => ({ runs: 3, failed: 3, stopped: 0, loadPerCore });
    for (const onMain of ["fail", "flaky"] as const) {
      const over = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: onMain }, tallies: { [FILE]: loaded(13.2) } });
      expect(await check({ failing: [fail(FILE)] }, "origin/main", over.d)).toBe(0);
      expect(over.out.told).toEqual([]);
      expect(over.out.lines.join("\n")).toContain("not filed: its failing runs ended at a load of 13.2 per core");
      const under = deps({ ci: { sha: MAIN, failing: new Set() }, onMain: { [FILE]: onMain }, tallies: { [FILE]: loaded(5) } });
      await check({ failing: [fail(FILE)] }, "origin/main", under.d);
      expect(under.out.told).toEqual([FILE]);
    }
    // The change's verdict never depends on the load: a file that passes on main stays the change's.
    const change = whose(FILE, null, "pass", MAIN, undefined, loaded(20));
    expect(heldForLoad(change)).toBe(change);
    expect(heldForLoad(whose(FILE, ciFailing([]), "flaky", MAIN, undefined, loaded(OVERLOAD_PER_CORE))).tell).toBe(false);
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

  test("a green last run is carried as already judged", async () => {
    const { d, out } = deps();
    expect(await check({ green: true, failing: [] }, "origin/main", d)).toBe(0);
    expect(out.ran).toEqual([]);
    expect(out.lines.join("\n")).toContain("already judged this head");
  });

  test(`at most ${MAX_MAIN_RUNS} files run on main; the rest are not judged`, async () => {
    const files = Array.from({ length: MAX_MAIN_RUNS + 2 }, (_, i) => `packages/cli/f${i}.test.ts`);
    const { d, out } = deps({ onMain: Object.fromEntries(files.map((f) => [f, "fail" as OnMain])) });
    expect(await check({ failing: files.map((f) => fail(f)) }, "origin/main", d)).toBe(0);
    expect(out.ran[0]).toHaveLength(MAX_MAIN_RUNS);
    expect(out.lines.filter((l) => l.includes(`only ${MAX_MAIN_RUNS} files are run on main`))).toHaveLength(2);
  });
});

describe("check before a red goes to the session (--tree)", () => {
  const before = (o: Parameters<typeof deps>[0]) => {
    const { d, out } = deps(o);
    const settled: Settled[] = [];
    return { d: { ...d, settle: (s: Settled) => void settled.push(s) }, out, settled };
  };
  const other = "packages/web/y.test.ts";
  const table: Array<[string, Parameters<typeof deps>[0], 0 | 1]> = [
    ["passes alone on the change: goes on", { onMain: { [FILE]: "cleared" } }, 0],
    ["fails on both: goes on", { onMain: { [FILE]: "fail" } }, 0],
    ["fails on the change, and on main fails once then passes: goes on", { onMain: { [FILE]: "flaky" } }, 0],
    ["main's CI fails it at main's head: goes on", { ci: { sha: MAIN, failing: new Set([FILE]) } }, 0],
    ["main's CI failed it at an older commit and main passes it now: back", { ci: ciFailing([FILE]), onMain: { [FILE]: "pass" } }, 1],
    ["passes on main, fails on the change: back (sd-7284)", { onMain: { [FILE]: "pass" } }, 1],
    ["main has no such file: back", { onMain: { [FILE]: "missing" } }, 1],
    ["its runs on main were stopped: goes on, not judged", { onMain: { [FILE]: "stopped" } }, 0],
    ["it found no test to run on main: back", { onMain: { [FILE]: "unrun" } }, 1],
    ["never run again (no scratch, no time left): back", { problem: "no time" }, 1],
  ];
  for (const [name, o, code] of table) {
    test(name, async () => {
      const { d, settled } = before(o);
      expect(await check({ failing: [fail(FILE)] }, "origin/main", d)).toBe(code);
      expect(settled[0].failing.length).toBe(code);
    });
  }

  test("each file is named and counted, and local-ci.json keeps only the session's as failing", async () => {
    const third = "packages/cli/src/z.test.ts";
    const { d, out, settled } = before({ onMain: { [FILE]: "cleared", [other]: "fail", [third]: "pass" } });
    expect(await check({ failing: [fail(FILE), fail(other, "test-web"), fail(third)] }, "origin/main", d)).toBe(1);
    const said = out.lines.join("\n");
    expect(said).toContain(`${FILE}: flaky under load: failed in the run and passed alone on this change`);
    expect(said).toContain(`${other}: not this change's: it fails on main`);
    expect(said).toContain(`${third}: goes to the session: it passes on main`);
    expect(out.lines.at(-1)).toBe("Local CI's reds: 1 flaky under load, 1 failing on main too, 0 not judged, 1 for the session.");
    expect(settled[0]).toMatchObject({ failing: [{ file: third }], flaky: [{ file: FILE }], on_main: [{ file: other }] });
  });

  test("one main could not finish is named not judged, beside one that goes back", async () => {
    const { d, out, settled } = before({ onMain: { [FILE]: "stopped", [other]: "pass" }, tallies: { [FILE]: { runs: 2, failed: 0, stopped: 2 } } });
    expect(await check({ failing: [fail(FILE), fail(other, "test-web")] }, "origin/main", d)).toBe(1);
    expect(out.lines).toContain(`  ${FILE}: not judged against main: its run on main aaaaaaaaa was stopped before a verdict, and so was a longer one (6 min)`);
    expect(out.lines.at(-1)).toBe("Local CI's reds: 0 flaky under load, 0 failing on main too, 1 not judged, 1 for the session.");
    expect(settled[0]).toMatchObject({ failing: [{ file: other }], not_judged: [{ file: FILE }] });
  });

  describe("one file's runs alone, when a run is stopped", () => {
    /** `answers`: how each run ends, in order, as "<where> <result>". Returns the verdict and each run's place and minutes. */
    const alone = async (answers: string[], late: (ms: number) => boolean = () => false) => {
      const ran: string[] = [];
      const left = [...answers];
      const { results, tallies } = await runAlone([FILE], { onChange: true, inMain: () => true, reruns: MAIN_RERUNS, late, run: async (_file, where, _attempt, ms) => {
        const [at, how] = left.shift()!.split(" ");
        expect(where).toBe(at as "change" | "main");
        ran.push(`${where} ${ms / 60_000}`);
        return how as Alone;
      } });
      expect(left).toEqual([]);
      return { result: results.get(FILE), tally: tallies.get(FILE), ran };
    };
    /** The station's 39 minutes on a clock that runs with the runs: a stopped or failed one takes its whole limit, a passing one a minute. */
    const inTime = async (ends: Record<string, (where: string, ms: number) => Alone>, onChange: boolean) => {
      let at = 0;
      const r = await runAlone(Object.keys(ends), { onChange, inMain: () => true, reruns: MAIN_RERUNS, late: (ms) => at + ms > 39 * 60_000, run: async (file, where, _attempt, ms) => {
        const how = ends[file](where, ms);
        at += how === "pass" ? 60_000 : ms;
        return how;
      } });
      return { ...r, minutes: at / 60_000 };
    };
    test("slow files ahead of the change's own failure never use up its time", async () => {
      const slowThenFails = (_: string, ms: number): Alone => (ms > 120_000 ? "fail" : "stopped");
      const { results, minutes } = await inTime({ slow1: slowThenFails, slow2: slowThenFails, mine: () => "pass" }, false);
      expect(results.get("mine")).toBe("pass");
      expect(minutes).toBeLessThanOrEqual(39);
    });
    test("after an unchanged fix, a file proven the change's ends the check: no longer run or rerun starts", async () => {
      for (const slow of ["stopped", "fail"] as const) {
        const ran: string[] = [];
        const { results } = await runAlone(["slow", "mine"], { onChange: false, inMain: () => true, reruns: MAIN_RERUNS, late: () => false, run: async (file, _where, _attempt, ms) => {
          ran.push(`${file} ${ms / 60_000}`);
          return file === "mine" ? "pass" : slow;
        } });
        expect(ran).toEqual(["slow 2", "mine 2"]);
        expect(results.get("mine")).toBe("pass");
      }
      // One proven only by its longer run ends it as well.
      const { minutes } = await inTime({ a: (_, ms) => (ms > 120_000 ? "pass" : "stopped"), b: () => "stopped" }, false);
      expect(minutes).toBe(5);
    });
    test("before a send-back every file still gets its longer run, since each red goes to the session by name", async () => {
      const { results } = await inTime({ slow: (where, ms) => (where === "main" && ms > 120_000 ? "fail" : "stopped"), mine: (where) => (where === "main" ? "pass" : "fail") }, true);
      expect(Object.fromEntries(results)).toEqual({ slow: "fail", mine: "pass" });
    });
    for (const [tally, said, told] of [
      [{ runs: 1, failed: 1, stopped: 0 }, "its one run failed", []],
      [{ runs: 2, failed: 1, stopped: 1 }, "1 of 2 runs failed and 1 was stopped before a verdict", []],
      [{ runs: 3, failed: 1, stopped: 2 }, "1 of 3 runs failed and 2 were stopped before a verdict", []],
      [{ runs: 3, failed: 2, stopped: 1 }, "2 of 3 runs failed and 1 was stopped before a verdict", [FILE]],
    ] as Array<[Tally, string, string[]]>) {
      test(`${said}: told to ${told.length ? "the Release Captain" : "nobody"}`, async () => {
        const { d, out } = deps({ ci: ciFailing([]), onMain: { [FILE]: "fail", [other]: "pass" }, tallies: { [FILE]: tally } });
        expect(await check({ failing: [fail(FILE), fail(other, "test-web")] }, "origin/main", d)).toBe(1);
        expect(out.told).toEqual(told);
        expect(out.lines.join("\n")).toContain(said);
      });
    }
    test("six files stopped every time end inside the station's time, each with a verdict or none", async () => {
      const { results, minutes } = await inTime(Object.fromEntries(Array.from({ length: MAX_MAIN_RUNS }, (_, i) => [`f${i}`, () => "stopped" as Alone])), false);
      expect([...results.values()]).toEqual(Array(MAX_MAIN_RUNS).fill("stopped"));
      expect(minutes).toBeLessThanOrEqual(39);
    });
    test("main gets one longer run, and passing it holds the change's failure against it (sd-7284)", async () => {
      expect(await alone(["change fail", "main stopped", "main pass"])).toMatchObject({ result: "pass", ran: ["change 2", "main 2", "main 6"] });
    });
    test("stopped twice on main: no verdict", async () => {
      expect(await alone(["change fail", "main stopped", "main stopped"])).toMatchObject({ result: "stopped", tally: { runs: 2, failed: 0, stopped: 2 } });
    });
    test("a slow file only stopped on the change gets main's longer limit too: passing, it is cleared", async () => {
      expect(await alone(["change stopped", "main stopped", "main pass", "change pass"])).toMatchObject({ result: "cleared", ran: ["change 2", "main 2", "main 6", "change 6"] });
      expect((await alone(["change stopped", "main stopped", "main pass", "change fail"])).result).toBe("pass");
    });
    test("a change that hangs where main passes in time goes back", async () => {
      expect((await alone(["change stopped", "main pass"])).result).toBe("pass");
    });
    test("with no time for the longer run there is no verdict", async () => {
      expect((await alone(["change fail", "main stopped"], (ms) => ms > 240_000)).result).toBe("stopped");
    });
  });

  test("a lint error goes back beside a flaky test", async () => {
    const { d, out } = before({ onMain: { [FILE]: "cleared" } });
    expect(await check({ failing: [fail(FILE), fail("packages/web/a.ts", "lint")] }, "origin/main", d)).toBe(1);
    expect(out.lines.at(-1)).toBe("Local CI's reds: 1 flaky under load, 0 failing on main too, 0 not judged, 1 for the session.");
  });

  test("a job that ran out of time sends nothing back, and the run says it did not finish, never that it passed", async () => {
    const { d, out } = before({ onMain: { [FILE]: "cleared" } });
    expect(await check({ failing: [fail(FILE), { ...fail(null, "ci-station"), test: "test-web" }] }, "origin/main", d)).toBe(0);
    expect(out.lines).toContain("Local CI did not finish: test-web had no verdict.");
  });

  test(`more than ${MAX_MAIN_RUNS} failing files: all go back and none runs again`, async () => {
    const { d, out } = before({});
    expect(await check({ failing: Array.from({ length: MAX_MAIN_RUNS + 1 }, (_, i) => fail(`packages/cli/f${i}.test.ts`)) }, "origin/main", d)).toBe(1);
    expect(out.ran).toEqual([]);
  });

  test("the real script: runs each file on the change and on main in a repository", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "send-back-")));
    try {
      const repo = join(root, "repo");
      const env: Record<string, string | undefined> = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
      const run = (cmd: string[], cwd = repo) => {
        const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
      };
      const put = (file: string, text: string) => (mkdirSync(dirname(join(repo, file)), { recursive: true }), writeFileSync(join(repo, file), text));
      const reads = (name: string) => `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("${name}", () => expect(readFileSync(import.meta.dir + "/${name}.txt", "utf8").trim()).toBe("good"));\n`;
      mkdirSync(repo);
      run(["git", "init", "-q", "-b", "main"]);
      put("packages/p/package.json", "{}");
      for (const [name, state] of [["load", "good"], ["both", "bad"], ["mine", "good"]]) put(`packages/p/${name}.test.ts`, reads(name)), put(`packages/p/${name}.txt`, state);
      run(["git", "add", "-A"]);
      run(["git", "commit", "-qm", "main"]);
      run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"]);
      put("packages/p/mine.txt", "bad");
      run(["git", "commit", "-qam", "the change"]);
      mkdirSync(join(root, "bin"));
      // ws acquire <name> --branch <b> --start-point <sha>, ws path, ws destroy; every other verb fails, as offline.
      writeFileSync(join(root, "bin/cast"), `#!/bin/bash\n[ "$1" = ws ] || exit 1\ncase "$2" in acquire) git worktree add -q -b "$5" "${root}/main" "$7" ;; path) [ -d "${root}/main" ] && echo "${root}/main" ;; destroy) [ -z "$HELD" ] || exit 1; git worktree remove --force "${root}/main" ;; esac\n`);
      chmodSync(join(root, "bin/cast"), 0o755);
      const json = join(root, "local-ci.json");
      const failing = ["load", "both", "mine"].map((n) => fail(`packages/p/${n}.test.ts`));
      // This machine's own bun marks what it runs; bunx answers with CI's, this process's own.
      writeFileSync(join(root, "bin/bun"), `#!/bin/bash\n[ "$1" = install ] && exit "\${INSTALL_EXIT:-0}"\nexport ON_OWN_BUN=1\nexec "${process.execPath}" "$@"\n`);
      writeFileSync(join(root, "bin/bunx"), `#!/bin/bash\necho "${process.execPath}"\n`);
      for (const f of ["bin/bun", "bin/bunx"]) chmodSync(join(root, f), 0o755);
      const ask = (files: CiFailure[], ...more: string[]) => {
        writeFileSync(json, JSON.stringify({ green: false, failing: files }));
        const r = run([process.execPath, join(import.meta.dir, "local-main-check.ts"), "--json", json, "--onto", "origin/main", "--scratch", "s", "--tree", repo, ...more]);
        return { ...r, json: JSON.parse(readFileSync(json, "utf8")) };
      };
      const all = ask(failing);
      expect(all.out).toContain("Local CI's reds: 1 flaky under load, 1 failing on main too, 0 not judged, 1 for the session.");
      expect(all.code).toBe(1);
      expect(all.json.failing.map((f: CiFailure) => f.file)).toEqual(["packages/p/mine.test.ts"]);
      expect(ask(failing.slice(0, 2)).code).toBe(0);
      // One that passes only on this machine's own bun was red on CI's, so it goes to the session.
      put("packages/p/bun.test.ts", `import { expect, test } from "bun:test";\ntest("bun", () => expect(process.env.ON_OWN_BUN).toBe("1"));\n`);
      expect(ask([fail("packages/p/bun.test.ts")]).json.failing.map((f: CiFailure) => f.file)).toEqual(["packages/p/bun.test.ts"]);
      const late = ask(failing.slice(0, 1), "--until", String(Math.floor(Date.now() / 1000)));
      expect(late.code).toBe(1);
      expect(late.out).toContain("time ran out before it was run again");
      expect(run(["git", "worktree", "list"]).out).not.toContain(`${root}/main`);
      expect(run(["git", "branch", "--list", "codecast/s"]).out.trim()).toBe("");

      // Where the machine keeps every workspace, each check uses the one the last left, moved to the newest main (ct-120026).
      const record = join(root, "records/s.head");
      const mains = () => run(["git", "worktree", "list"]).out.split("\n").filter((l) => l.startsWith(`${root}/main`)).length;
      env.HELD = "1";
      try {
        for (const round of [1, 2, 3]) {
          const next = run(["git", "commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", `main ${round}`]).out.trim();
          run(["git", "update-ref", "refs/remotes/origin/main", next]);
          const r = ask(failing.slice(1, 2), "--scratch-record", record);
          expect(r.out).toContain("1 failing on main too");
          expect(r.out).toContain("Local CI left its scratch workspace s in place: its removal was refused");
          expect(mains()).toBe(1);
          expect(run(["git", "-C", join(root, "main"), "rev-parse", "HEAD"]).out.trim()).toBe(next);
          expect(readFileSync(record, "utf8").trim()).toBe(next);
          expect(run(["git", "branch", "--list", "codecast/s"]).out.trim()).toBe("");
        }
        // With packages it could not install, a failure there says nothing of main, so the file goes to the session.
        env.INSTALL_EXIT = "1";
        const stale = ask(failing.slice(1, 2), "--scratch-record", record);
        expect(stale.code).toBe(1);
        expect(stale.out).toContain("0 failing on main too");
        expect(stale.out).toContain("the packages of its scratch workspace s could not be installed");
        expect(stale.json.failing.map((f: CiFailure) => f.file)).toEqual(["packages/p/both.test.ts"]);
        expect(mains()).toBe(1);
      } finally { delete env.HELD; delete env.INSTALL_EXIT; }
      ask(failing.slice(1, 2), "--scratch-record", record);
      expect(mains()).toBe(0);
      expect(existsSync(record)).toBe(false);

      // Nothing it removes may be the only copy of something (ct-119985).
      const main = run(["git", "rev-parse", "origin/main"]).out.trim();
      const scratch = () => run(["git", "worktree", "add", "-q", "-b", "codecast/s", join(root, "main"), "origin/main"]);
      const drop = () => run([process.execPath, "-e", `const { dropScratch } = await import(${JSON.stringify(join(import.meta.dir, "local-main-check.ts"))}); console.log(dropScratch("s", ${JSON.stringify(main)}, ${JSON.stringify(join(root, "ws.log"))}).join("\\n"))`]).out;
      scratch();
      writeFileSync(join(root, "main/unsaved.txt"), "only here");
      // Another's workspace of that name is neither used nor removed.
      const taken = ask(failing.slice(0, 1)).out;
      expect(existsSync(join(root, "main/unsaved.txt"))).toBe(true);
      expect(taken).toContain("codecast/s exists already");
      expect(drop()).toContain("Local CI left its scratch workspace s in place: it holds files that are not committed.");
      expect(readFileSync(join(root, "main/unsaved.txt"), "utf8")).toBe("only here");
      rmSync(join(root, "main/unsaved.txt"));
      run(["git", "-C", join(root, "main"), "commit", "-q", "--allow-empty", "-m", "own commit"]);
      expect(drop()).toContain("it holds a commit this check did not make");
      expect(run(["git", "log", "-1", "--format=%s", "codecast/s"]).out.trim()).toBe("own commit");
      run(["git", "-C", join(root, "main"), "reset", "-q", "--keep", main]);
      expect(drop().trim()).toBe("");
      expect(run(["git", "worktree", "list"]).out).not.toContain(`${root}/main`);
      expect(run(["git", "branch", "--list", "codecast/s"]).out.trim()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("what the Release Captain is told", () => {
  const load = { avg: [49.15, 57.2, 66.62], cores: 16 };
  test("pool judged an older commit: lower urgency, never machine-only", () => {
    const body = releaseBody(whose(FILE, ciFailing([]), "fail", MAIN), MAIN, "ct-1", "mac-1", load, "boom");
    const [title, ...rest] = body.split("\n");
    expect(title).toBe(`Pool CI has not judged main aaaaaaaaa yet; ${FILE} fails on mac-1`);
    expect(rest.join("\n")).toContain("Lower urgency.");
    expect(rest.join("\n")).toContain("(it passed the file at bbbbbbbbb)");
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
  test("with no judged pool run it is told at lower urgency, never as main failing it", () => {
    const body = releaseBody(whose(FILE, null, "fail", MAIN), MAIN, undefined, "mac-1", load, "boom");
    const [title, ...rest] = body.split("\n");
    expect(title).toBe(`Pool CI has not judged main aaaaaaaaa yet; ${FILE} fails on mac-1`);
    expect(rest.join("\n")).toStartWith("Lower urgency.");
    expect(body).not.toContain("passed the file at");
    expect(body).not.toContain("Main fails");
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
  test("a timeout prints no frame: failingLine finds the failing test's name in the file", () => {
    const out = "(pass) A > ok [0.2ms]\n(fail) CodexProfileServers > a probe that ignores SIGTERM is killed [5000.13ms]\n  ^ this test timed out after 5000ms.";
    const source = 'describe("CodexProfileServers", () => {\n  test("ok", () => {});\n  test("a probe that ignores SIGTERM is killed", async () => {';
    expect(failingLine(FILE, out, source)).toBe(3);
    expect(failingLine(FILE, out, "nothing by that name")).toBeNull();
    expect(failingLine(FILE, out)).toBeNull();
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
