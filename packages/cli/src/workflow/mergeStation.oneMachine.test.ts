import { describe, expect, test } from "bun:test";
import { spawnSync } from "../proc.js";
import { T, setup } from "./mergeStation.testkit";
import { fast, line, mate, mateLands, onOrigin, subjects, type Setup } from "./mergeStation.batch.testkit";

// A red group on a pool of one CI machine (ct-117060). On 2026-12-22 the holder's own run waited behind the group's
// rerun, went green after its 25 minutes, and the next turn paid for everything again: nothing landed for 75 minutes.

delete process.env.task_id;

const MIN = 60_000;
type Has = (file: string) => boolean;

describe("cast ship land with one CI machine: a red group", () => {
  /** A pool of one machine on a clock of its own: runs go one at a time in the order asked, `minutes` each, and a sha
   *  keeps its last verdict. A request for a sha still in line joins it. `fails` names a commit's failing test, or with
   *  `job:` in front the job that failed naming none. */
  function machine(s: Setup, minutes: number, fails: (has: Has) => string | null) {
    const clock = { t: 0 };
    const rows = new Map<string, { landing: string; done: number; conclusion: string }>();
    const asks: string[] = [];
    let free = 0;
    const has = (sha: string): Has => (file) => [["--git-dir", s.origin], ["-C", s.work]].some((g) => spawnSync("git", [...g, "cat-file", "-e", `${sha}:${file}`]).status === 0);
    const state = (sha: string) => {
      const r = rows.get(sha);
      return !r ? null : clock.t >= r.done ? { status: "completed", conclusion: r.conclusion } : { status: "requested", conclusion: null };
    };
    s.answers["/cli/ci/request"] = (b) => {
      const now = state(b.sha);
      if (now && !(b.again && now.status === "completed")) return now;
      asks.push(b.sha);
      free = Math.max(free, clock.t) + minutes * MIN;
      rows.set(b.sha, { landing: b.landing, done: free, conclusion: fails(has(b.sha)) ? "failure" : "success" });
      return state(b.sha);
    };
    s.answers["/cli/ci/show"] = (b) => {
      const now = state(b.sha);
      if (!now) return { requests: [], runs: [] };
      const test = fails(has(b.sha));
      // ci.yml's `verify` job is red in every red run, naming no test.
      const jobs = [test?.startsWith("job:") ? { name: test.slice(4), conclusion: "failure", failing: [] } : { name: "test-cli", conclusion: "failure", failing: [{ file: "src/x.test.ts", test }] }, { name: "verify", conclusion: "failure", failing: [] }];
      return {
        requests: [{ run_kind: "landing", ...now }],
        runs: now.conclusion ? [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: now.conclusion, started_at: rows.get(b.sha)!.done, jobs: now.conclusion === "failure" ? jobs : [] }] : [],
      };
    };
    // A wait lets every read already under way finish first, as 15 real seconds do.
    return { clock, asks, has, land: { ...fast, landingCi: { budgetMs: 25 * MIN, now: () => clock.t, sleep: async (ms: number) => { await Bun.sleep(0); clock.t += ms; } } } };
  }
  /** The holder, built on an older main, and one landing behind it. */
  function two(s: Setup) {
    const head = s.branch("feature.txt", "new\n");
    const main = s.advanceMain("other.txt", "theirs\n");
    const next = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
    line(s, [next.place]);
    return { head, main, next };
  }

  test("the holder is green and its mate red: the holder lands inside the 25 minutes, and the mate's own turn starts from the red verdict the group left", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 10, (has) => (has("two.txt") ? "breaks" : null));
      expect((await s.land(w.head, m.land)).code).toBe(0);
      expect(m.clock.t).toBeLessThanOrEqual(25 * MIN);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      // The group's second run had not ended, so one red run is all there is: nobody is blamed on it yet.
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");

      // The mate rebased onto the holder's commit is the very commit the group ran on: the run still going is its own.
      const group = m.asks[0];
      s.answers["/cli/repo-lease/history"] = () => ({ waiting: [] });
      const asked = m.asks.length;
      const r = await mateLands(s, w.next, m.land);
      expect(r.code).toBe(7);
      expect(r.line).toContain("src/x.test.ts  breaks");
      expect(m.asks.slice(asked)).toEqual([group]);
    } finally { s.done(); }
  }, T);

  test("at 7 minutes a run, a red mate leaves the line in the same turn with its failing tests, and the holder lands", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 7, (has) => (has("two.txt") ? "breaks" : null));
      expect((await s.land(w.head, m.land)).code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      const asked = m.asks.length;
      const r = await mateLands(s, w.next, m.land);
      expect(r.code).toBe(7);
      expect(r.line).toContain("src/x.test.ts  breaks");
      expect(m.asks.length).toBe(asked);
    } finally { s.done(); }
  }, T);

  test("the turn ends with the group red once and the holder red on another test: nobody is blamed, and the holder keeps its place", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 10, (has) => (has("two.txt") ? "breaks" : "flaky"));
      const r = await s.land(w.head, m.land);
      expect(r.code).toBe(4);
      expect(r.line).toContain("on other tests than the batch's top; no landing is blamed");
      expect(s.originMain()).toBe(w.main);
    } finally { s.done(); }
  }, T);

  test("the holder is red: its own run right after the group's says so, and it leaves with its failing tests without the group's second run", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 12, (has) => (has("feature.txt") ? "breaks" : null));
      const r = await s.land(w.head, m.land);
      expect(r.code).toBe(7);
      expect(r.line).toContain("src/x.test.ts  breaks");
      expect(m.clock.t).toBeLessThan(25 * MIN);
      expect(s.originMain()).toBe(w.main);
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(w.next.sha);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
    } finally { s.done(); }
  }, T);

  test("the holder's own run goes green after its turn ended: the next turn lands it at once, with no run paid for", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 14, (has) => (has("two.txt") ? "breaks" : null));
      const first = await s.land(w.head, m.land);
      expect(first.code).toBe(4);
      expect(s.originMain()).toBe(w.main);
      m.clock.t = 40 * MIN;
      const asked = m.asks.length;
      // A rebase a second later dates its commits anew.
      await Bun.sleep(1100);
      expect((await s.land(w.head, m.land)).code).toBe(0);
      expect(m.asks.length).toBe(asked);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
    } finally { s.done(); }
  }, T);

  test("a holder red on another test than the group is not blamed because both runs' verify job is red", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 5, (has) => (has("two.txt") ? "breaks" : "flaky"));
      const r = await s.land(w.head, m.land);
      expect(r.code).toBe(2);
      expect(r.line).toContain("on other tests than the batch's top; no landing is blamed");
      expect(s.originMain()).toBe(w.main);
    } finally { s.done(); }
  }, T);

  for (const minutes of [5, 10]) test(`the holder breaks a job that names no test and its mate breaks a test, ${minutes} minutes a run: the shared job blames the holder`, async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, minutes, (has) => (has("feature.txt") ? "job:build" : null));
      const show = s.answers["/cli/ci/show"];
      // The group fails the mate's test as well, beside the holder's build.
      s.answers["/cli/ci/show"] = (b) => {
        const r = show(b) as any;
        if (m.has(b.sha)("two.txt")) for (const x of r.runs) x.jobs.unshift({ name: "test-cli", conclusion: "failure", failing: [{ file: "src/x.test.ts", test: "breaks" }] });
        return r;
      };
      const r = await s.land(w.head, m.land);
      expect(r.code).toBe(7);
      expect(r.line).toContain("build");
      expect(m.clock.t).toBeLessThan(25 * MIN);
    } finally { s.done(); }
  }, T);

  test("two jobs that name no test are two failures: verify, red in both runs, does not make them one", async () => {
    const s = setup();
    try {
      const w = two(s);
      const m = machine(s, 5, (has) => (has("two.txt") ? "job:build" : "job:lint"));
      const r = await s.land(w.head, m.land);
      expect(r.code).toBe(2);
      expect(r.line).toContain("on other tests than the batch's top; no landing is blamed");
    } finally { s.done(); }
  }, T);

  test("a commit message with no final newline still carries its run's trailer, for the holder and its mate", async () => {
    const s = setup();
    try {
      const w = two(s);
      // `git commit-tree` from stdin, as tools that write commits themselves make them.
      const bare = (sha: string) => {
        const r = spawnSync("git", ["-C", s.work, "commit-tree", `${sha}^{tree}`, "-p", `${sha}^`], { input: "Update README.md", encoding: "utf-8" });
        expect(s.git(s.work, "cat-file", "-p", r.stdout.trim()).endsWith("README.md")).toBe(true);
        return r.stdout.trim();
      };
      s.git(s.work, "fetch", "-q", "origin", "refs/heads/land/run_2");
      const next = { ...w.next, sha: bare(w.next.sha) };
      s.git(s.work, "push", "-q", "--force", "origin", `${next.sha}:refs/heads/land/run_2`);
      line(s, [{ ...next.place, note: next.place.note.replace(w.next.sha, next.sha) }]);
      const m = machine(s, 5, () => null);
      expect((await s.land(bare(w.head), m.land)).code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin", "main");
      expect(s.git(s.work, "log", "-2", "--format=%s|%(trailers:key=Codecast-Run,valueonly,separator=%x20)", "origin/main").split("\n")).toEqual(["Update README.md|run_2", "Update README.md|run_1"]);
    } finally { s.done(); }
  }, T);
});
