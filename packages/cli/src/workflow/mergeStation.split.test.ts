import { describe, expect, test } from "bun:test";
import { spawnSync } from "../proc.js";
import { T, setup } from "./mergeStation.testkit";
import type { Exec } from "../lineMerge";
import { PROBES_AT_ONCE, splitPoints } from "./landingCi";
import { RUN, fast, line, mate, mateLands, onOrigin, subjects, type Setup } from "./mergeStation.batch.testkit";

// A red batch split (landSplit.ts): CI red twice on a batch's top runs once on every shorter stack at once; main takes
// the longest green one, the first red landing is blamed (the holder's exit 7, or a mate's marker on land-red/<run>),
// and a stack with no verdict, red on other tests than the top's, or red only where main is blames nobody.

delete process.env.task_id;

describe("cast ship land holding the lease: a red batch split", () => {
  type Has = (file: string) => boolean;
  /** A pool that fails a run on any commit `red` picks (on the test `test` names), ends one `infra` picks without a
   *  verdict, and leaves one `queued` picks queued. A commit `passedBefore` picks shows a pass before any request; one
   *  `stale` picks holds an earlier verdict, given back to a request that does not ask again. Main's own run of `mainRed`
   *  fails the same test. A run of a commit `slow` picks takes that many ms of the fake clock it reads; one `noJobs`
   *  picks fails naming no job. A run (the commit's nth) `other` picks fails a test of its own in place of that; `job`
   *  names the job a commit's failure is in. Every request and its sha is kept. */
  function pool(s: Setup, o: { red: (has: Has) => boolean; test?: (has: Has) => string; infra?: (has: Has) => boolean; queued?: (has: Has) => boolean;
    passedBefore?: (has: Has, sha: string) => boolean; stale?: (has: Has) => string | undefined; mainRed?: string;
    slow?: { ms: (has: Has) => number; now: () => number }; noJobs?: (has: Has) => boolean; other?: (has: Has, run: number) => boolean; job?: (has: Has) => string; note?: string }) {
    const verdict = new Map<string, string>();
    const ready = new Map<string, number>();
    const asks: Array<{ sha: string; again: boolean }> = [];
    const hasAt = (sha: string) => hasIn(s, sha);
    const nth = (sha: string) => asks.filter((a) => a.sha === sha).length;
    const job = (sha: string) => ({ name: o.job?.(hasAt(sha)) ?? "test-cli", conclusion: "failure", ...(o.note ? { note: o.note } : {}), failing: [{ file: "src/x.test.ts", test: o.other?.(hasAt(sha), nth(sha)) ? "another" : o.test?.(hasAt(sha)) ?? "breaks" }] });
    const run = (sha: string, conclusion: string, kind = "landing") => ({ kind: "runner", run_kind: kind, name: "acme-ci", status: "completed", conclusion, started_at: asks.length, url: `https://ci/${sha.slice(0, 7)}`, jobs: conclusion === "failure" && !o.noJobs?.(hasAt(sha)) ? [job(sha)] : [] });
    s.answers["/cli/ci/request"] = (b) => {
      asks.push({ sha: b.sha, again: !!b.again });
      const has = hasAt(b.sha);
      const old = o.stale?.(has);
      if (old && !b.again && !verdict.has(b.sha)) return { status: "completed", conclusion: old };
      if (o.queued?.(has)) return { status: "queued", conclusion: null };
      const conclusion = o.infra?.(has) ? "infra" : o.red(has) || o.other?.(has, nth(b.sha)) ? "failure" : "success";
      verdict.set(b.sha, conclusion);
      const ms = o.slow?.ms(has) ?? 0;
      if (ms) { ready.set(b.sha, o.slow!.now() + ms); return { status: "queued", conclusion: null }; }
      return { status: "completed", conclusion };
    };
    s.answers["/cli/ci/show"] = (b) => {
      const has = hasAt(b.sha);
      const v = verdict.get(b.sha) ?? (o.passedBefore?.(has, b.sha) ? "success" : undefined);
      const old = verdict.has(b.sha) ? undefined : o.stale?.(has);
      return {
        requests: [...(ready.has(b.sha) ? [{ run_kind: "landing", status: o.slow!.now() >= ready.get(b.sha)! ? "completed" : "queued", conclusion: verdict.get(b.sha) }] : []), ...(o.queued?.(has) && asks.some((a) => a.sha === b.sha) ? [{ run_kind: "landing", status: "queued" }] : []), ...(old ? [{ run_kind: "landing", status: "completed", conclusion: old }] : [])],
        runs: [...(v ? [run(b.sha, v)] : []), ...(b.sha === o.mainRed ? [run(b.sha, "failure", "main")] : [])],
      };
    };
    return { get asks() { return asks.map((a) => a.sha); }, calls: asks };
  }
  /** Whether `sha`'s tree holds a file: on origin, or in the station's own tree, before a commit is pushed. */
  const hasIn = (s: Setup, sha: string): Has => (file) => [["--git-dir", s.origin], ["-C", s.work]].some((g) => spawnSync("git", [...g, "cat-file", "-e", `${sha}:${file}`]).status === 0);
  /** Three in line: the holder, run_2 and run_3, whose change CI finds red. */
  function three(s: Setup, files = { holder: "feature.txt", two: "two.txt", three: "three.txt" }) {
    const main = s.main();
    const head = s.branch(files.holder, "new\n");
    const two = mate(s, "run_2", [[files.two, "two\n"]], "ct-2");
    const thr = mate(s, "run_3", [[files.three, "three\n"]], "ct-3");
    line(s, [two.place, thr.place]);
    return { main, head, two, three: thr, isTwo: (has: Has) => has(files.two) && !has(files.three), isThree: (has: Has) => has(files.three) };
  }
  const blockers = (s: Setup) => s.casts().filter((c) => c[1] === "comment" && c.at(-1) === "blocker").map((c) => c[2]);

  test("red on the top of four: CI runs on each shorter stack at once, main takes the holder and the first mate, the third gets the brief, the fourth keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]], "ct-3");
      const four = mate(s, "run_4", [["four.txt", "four\n"]], "ct-4");
      line(s, [two.place, three.place, four.place]);
      const p = pool(s, { red: (has) => has("three.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // The top, the holder alone, the top once more for a flake, then the first 2 and 3 beside it.
      expect(p.asks.length).toBe(5);
      expect(p.asks[2]).toBe(p.asks[0]);
      expect(p.asks[1]).toBe(s.git(s.root, "--git-dir", s.origin, "rev-parse", "main~1"));
      expect(new Set(p.asks).size).toBe(4);
      // run_3's brief sits on its own stacked commit, for its station to read; run_4 gets nothing.
      const marker = onOrigin(s, "refs/heads/land-red/run_3");
      expect(marker).not.toBe("");
      s.git(s.work, "fetch", "-q", "origin", "refs/heads/land-red/run_3");
      expect(s.git(s.work, "log", "-1", "--format=%(trailers:key=Codecast-Run,valueonly)", `${marker}^`)).toBe("run_3");
      expect(s.git(s.work, "log", "-1", "--format=%B", marker)).toContain(`then on this change stacked on the first 2 (run ${RUN}, ct-2 (run run_2)), https://ci/`);
      expect(blockers(s)).toEqual(["ct-3"]);
      expect(onOrigin(s, "refs/heads/land/run_4")).toBe(four.sha);
      expect(onOrigin(s, "refs/heads/land-red/run_4")).toBe("");
      for (const n of [1, 2, 3]) expect(onOrigin(s, `refs/heads/land-probe/${RUN}/${n}`)).toBe("");
      expect(s.logged.some((l) => l.startsWith("ct-3 (run run_3) is the first red in the batch"))).toBe(true);

      // run_2 lands by its trailer; run_3's own station reads the brief and exits 7 without the lease.
      expect((await mateLands(s, two)).code).toBe(0);
      const leases = s.posts.filter((x) => x.path === "/cli/repo-lease").length;
      process.env.task_id = "ct-3";
      const red = await mateLands(s, three).finally(() => { delete process.env.task_id; });
      expect(red.code).toBe(7);
      expect(blockers(s)).toEqual(["ct-3"]);
      expect(red.line).toContain("while those were green, so they land without it");
      expect(s.posts.filter((x) => x.path === "/cli/repo-lease").length).toBe(leases);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
    } finally { s.done(); }
  }, T);

  test("red on a test that failed twice inside the top's own run: the top is not run again, and the split goes the same way", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, note: "failed again when run once more: src/x.test.ts > breaks" });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // The top, then the holder alone and the first 2, each once.
      expect(p.asks.length).toBe(3);
      expect(new Set(p.asks).size).toBe(3);
      expect(blockers(s)).toEqual(["ct-3"]);
    } finally { s.done(); }
  }, T);

  test("red once and green when run again: the whole batch lands without waiting for the probes asked beside it, and they are dropped", async () => {
    const s = setup();
    try {
      const w = three(s);
      let tops = 0, t = 0;
      // The probes never get a host; the top is red the first time only, and its second run takes a poll.
      const p = pool(s, { red: (has) => w.isThree(has) && ++tops === 1, queued: (has) => !w.isThree(has), slow: { ms: (has) => (w.isThree(has) ? 10_000 : 0), now: () => t } });
      const r = await s.land(w.head, { ...fast, landingCi: { budgetMs: 25 * 60_000, now: () => t, sleep: async (ms) => { t += ms; } } });
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_3: three.txt"]);
      expect(p.calls.length).toBe(4);
      expect(t).toBeLessThan(2 * 60_000);
      for (const n of [1, 2]) expect(onOrigin(s, `refs/heads/land-probe/${RUN}/${n}`)).toBe("");
      for (const run of ["run_2", "run_3"]) expect(onOrigin(s, `refs/heads/land-red/${run}`)).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("the holder itself red: exit 7 with the brief of CI on it alone, and every mate keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      line(s, [two.place]);
      const p = pool(s, { red: (has) => has("feature.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(7);
      expect(r.line).toContain("then on this change alone, https://ci/");
      expect(r.line).toContain("src/x.test.ts  breaks");
      expect(p.asks.length).toBe(3);
      expect(s.originMain()).toBe(main);
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a shorter stack CI gives no verdict on blames nobody: the green one below it lands, and no marker is left", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]], "ct-3");
      line(s, [two.place, three.place]);
      pool(s, { red: (has) => has("three.txt"), infra: (has) => has("two.txt") && !has("three.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("gave no verdict on the first 2 of the batch") && l.includes("no landing is blamed, and the first 1"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(onOrigin(s, "refs/heads/land/run_3")).toBe(three.sha);
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a probe the pool ends without a verdict is asked again, as the top is: the holder lands and the red mate is blamed", async () => {
    const s = setup();
    try {
      const w = three(s);
      let infra = 0;
      // The holder's own tip alone ends infra once, then passes (ct-112403's H3: one 37 s infra run lost the split).
      const p = pool(s, { red: w.isThree, infra: (has) => !has("two.txt") && !has("three.txt") && infra++ < 1 });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
      expect(blockers(s)).toEqual(["ct-3"]);
      expect(p.calls.filter((c) => !hasIn(s, c.sha)("two.txt")).map((c) => c.again)).toEqual([false, true]);
    } finally { s.done(); }
  }, T);

  test("no verdict on the batch, or on any shorter stack: exit 4, nothing lands, and every mate keeps its place", async () => {
    for (const where of ["top", "probe"] as const) {
      const s = setup();
      try {
        const w = three(s);
        pool(s, where === "top" ? { red: () => false, infra: () => true } : { red: w.isThree, infra: (has) => !w.isThree(has) });
        const r = await s.land(w.head, fast);
        expect(r.code).toBe(4);
        expect(r.line).toContain("keeps its place in line (1 of 3 turns with no verdict)");
        expect(s.originMain()).toBe(w.main);
        expect(onOrigin(s, "refs/heads/land/run_2")).toBe(w.two.sha);
        expect(onOrigin(s, "refs/heads/land/run_3")).toBe(w.three.sha);
        expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
        expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
        expect(blockers(s)).toEqual([]);
      } finally { s.done(); }
    }
  }, T);

  test("a mate whose red verdict a batch ahead left for it stays out of the next batch", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]]);
      s.git(s.root, "--git-dir", s.origin, "update-ref", "refs/heads/land-red/run_2", two.sha);
      line(s, [two.place, three.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_3: three.txt"]);
      expect(s.logged).toContain("ct-2 has CI's red verdict waiting for it, so it stays out of the batch");
    } finally { s.done(); }
  }, T);

  test("red only where main is red blames nobody: the holder lands alone and its mate keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      line(s, [two.place]);
      pool(s, { red: (has) => has("two.txt"), mainRed: main });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes(`only where main at ${main.slice(0, 10)} fails too; no landing is blamed`))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);
  test("a holder's tip CI already passed, before its trailer included, lands alone at once: a batch would be a new commit to pay CI for", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, passedBefore: (_has, sha) => sha === w.head });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(p.asks).toEqual([]);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      for (const m of [w.two, w.three]) expect(onOrigin(s, `refs/heads/land/${m.run}`)).toBe(m.sha);
    } finally { s.done(); }
  }, T);

  test("a holder CI already passed takes the line with it when four wait", async () => {
    const s = setup();
    try {
      const main = s.main(), head = s.branch("feature.txt", "new\n");
      line(s, [2, 3, 4, 5].map((i) => mate(s, `run_${i}`, [[`${i}.txt`, "x\n"]]).place));
      const p = pool(s, { red: () => false, passedBefore: (_has, sha) => sha === head });
      expect((await s.land(head, fast)).code).toBe(0);
      expect(p.asks).toEqual([s.originMain()]);
      expect(subjects(s, `${main}..${s.originMain()}`).length).toBe(5);
    } finally { s.done(); }
  }, T);

  test("a red batch of 24 is split in two rounds of at most seven: 17 land, the 18th gets the brief, the rest keep their places", async () => {
    const s = setup();
    try {
      const main = s.main(), head = s.branch("feature.txt", "new\n");
      const behind = Array.from({ length: 23 }, (_, i) => i + 2);
      line(s, behind.map((i) => mate(s, `run_${i}`, [[`${i}.txt`, "x\n"]], `ct-${i}`).place));
      const p = pool(s, { red: (has) => has("18.txt") });
      expect((await s.land(head, fast)).code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`).length).toBe(17);
      expect(blockers(s)).toEqual(["ct-18"]);
      // The top twice, the holder's own, and two rounds.
      expect(p.asks.length).toBeLessThanOrEqual(3 + 2 * PROBES_AT_ONCE);
      expect(onOrigin(s, "refs/heads/land/run_19")).not.toBe("");
    } finally { s.done(); }
  }, T);

  test("wherever the red landing sits in 24, two rounds find it", () => {
    for (let red = 0; red < 23; red++) {
      const probes = Array.from({ length: 23 }, () => ({ state: "unjudged" as "passed" | "failed" | "unjudged" }));
      const tried = new Set([0]);
      probes[0].state = red === 0 ? "failed" : "passed";
      let rounds = 0;
      for (let next = splitPoints(probes, tried); next.length; next = splitPoints(probes, tried)) {
        rounds++;
        expect(next.length).toBeLessThanOrEqual(PROBES_AT_ONCE);
        for (const i of next) { tried.add(i); probes[i].state = i < red ? "passed" : "failed"; }
      }
      expect(rounds).toBeLessThanOrEqual(2);
      expect(probes.map((p) => p.state).lastIndexOf("passed") + 1).toBe(red);
      expect(probes[red].state).toBe("failed");
    }
  });

  test("a stack CI already passed counts as passed without a run", async () => {
    const s = setup();
    try {
      const w = three(s);
      // Passed since the turn began (a run asked while run_2 waited): one passed before it lands with no run at all.
      const p: ReturnType<typeof pool> = pool(s, { red: w.isThree, passedBefore: (sha) => p.asks.length > 0 && w.isTwo(sha) });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // The top twice and the holder alone: the stack of two was passed already.
      expect(p.asks.length).toBe(3);
      expect(p.asks[2]).toBe(p.asks[0]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
    } finally { s.done(); }
  }, T);

  test("a split with a before-merge step runs it from the kept stack, never the red top", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const w = three(s, { holder: "web/holder.ts", two: "api/two.ts", three: "api/three.ts" });
      pool(s, { red: w.isThree });
      const steps: Array<{ tip: string; head: string }> = [];
      const r = await s.land(w.head, { ...fast, runStep: async (_c, cwd, _l, env) => { steps.push({ tip: env!.CAST_SHIP_TIP, head: s.git(cwd, "rev-parse", "HEAD") }); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      const top = s.originMain();
      expect(subjects(s, `${w.main}..${top}`)).toEqual(["change: web/holder.ts", "run_2: api/two.ts"]);
      expect(steps).toEqual([{ tip: top, head: top }]);
      expect(hasIn(s, top)("api/three.ts")).toBe(false);
    } finally { s.done(); }
  }, T);

  test("the probes share CI's budget: the top's first run spends part of it, and one still queued gives up at the same deadline, blaming nobody", async () => {
    const s = setup();
    try {
      const w = three(s);
      let t = 0;
      // Each run of the top takes 10 s (seen at the next 15 s poll): the probes start at t = 15 s of a 60 s budget.
      pool(s, { red: w.isThree, queued: w.isTwo, slow: { ms: (has) => (w.isThree(has) ? 10_000 : 0), now: () => t } });
      const r = await s.land(w.head, { ...fast, landingCi: { budgetMs: 60_000, now: () => t, sleep: async (ms) => { t += ms; } } });
      expect(t).toBe(60_000);
      expect(s.logged.some((l) => l.startsWith("CI (acme-ci) failed twice on the batch's top"))).toBe(true);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("gave no verdict on the first 2 of the batch") && l.includes("did not answer within 1 min"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a top whose red verdict names no failing job blames nobody, and says so", async () => {
    const s = setup();
    try {
      const w = three(s);
      pool(s, { red: w.isThree, noJobs: w.isThree });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      expect(s.logged.some((l) => l.includes("verdict names no failing job to tell whose red it is; no landing is blamed"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a shorter stack red on other tests than the top's blames nobody: a flake there is no verdict", async () => {
    const s = setup();
    try {
      const w = three(s);
      pool(s, { red: (has) => has("two.txt"), test: (has) => (has("three.txt") ? "breaks" : "flaky") });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("on other tests than the batch's top; no landing is blamed"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  for (const [what, onFlake] of [["red on a flaky test", "red"], ["with no verdict", "infra"]] as const) {
    test(`a shorter stack ${what} holds nothing back under a longer one CI passed: the first three land, the fourth gets the brief`, async () => {
      const s = setup();
      try {
        const main = s.main();
        const head = s.branch("feature.txt", "new\n");
        const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
        const three = mate(s, "run_3", [["three.txt", "three\n"]], "ct-3");
        const four = mate(s, "run_4", [["four.txt", "four\n"]], "ct-4");
        line(s, [two.place, three.place, four.place]);
        const flaky = (has: Has) => has("two.txt") && !has("three.txt");
        pool(s, { red: (has) => has("four.txt") || (onFlake === "red" && flaky(has)), test: (has) => (has("four.txt") ? "breaks" : "flaky"), ...(onFlake === "infra" ? { infra: flaky } : {}) });
        const r = await s.land(head, fast);
        expect(r.code).toBe(0);
        expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_3: three.txt"]);
        expect(blockers(s)).toEqual(["ct-4"]);
        expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
        expect(onOrigin(s, "refs/heads/land-red/run_4")).not.toBe("");
        expect(s.logged.some((l) => l.includes("passed the first 3 of the batch together"))).toBe(true);
      } finally { s.done(); }
    }, T);
  }

  for (const late of ["its detail read", "its next poll"] as const) {
    test(`a longer stack that has passed but waits on ${late} still counts before a shorter red one is blamed: four land, and the third gets no brief`, async () => {
      const s = setup();
      try {
        const main = s.main();
        const head = s.branch("feature.txt", "new\n");
        const mates = ["two", "three", "four", "five"].map((n, i) => mate(s, `run_${i + 2}`, [[`${n}.txt`, `${n}\n`]], `ct-${i + 2}`));
        line(s, mates.map((m) => m.place));
        // The holder alone gets no verdict, two pass, three fail the test the top fails, four pass.
        const p = pool(s, { red: (has) => has("five.txt") || (has("three.txt") && !has("four.txt")), infra: (has) => !has("two.txt"),
          ...(late === "its next poll" ? { slow: { ms: (has: Has) => has("four.txt") && !has("five.txt") ? 1 : 0, now: () => Date.now() } } : {}) });
        const isFour = (sha: string) => hasIn(s, sha)("four.txt") && !hasIn(s, sha)("five.txt");
        const show = s.answers["/cli/ci/show"];
        const slow = () => new Promise<void>((r) => setTimeout(r, 1_500));
        if (late === "its detail read") s.answers["/cli/ci/show"] = async (b) => { const r = show(b); if (isFour(b.sha) && p.asks.includes(b.sha)) await slow(); return r; };
        const r = await s.land(head, { ...fast, landingCi: { sleep: slow } });
        expect(r.code).toBe(0);
        expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_3: three.txt", "run_4: four.txt"]);
        expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
        expect(onOrigin(s, "refs/heads/land-red/run_5")).not.toBe("");
        expect(blockers(s)).toEqual(["ct-5"]);
      } finally { s.done(); }
    }, T);
  }

  test("the whole batch has passed when run again but waits on its next poll: all four land, and nobody is blamed for a shorter red one", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const mates = ["two", "three", "four"].map((n, i) => mate(s, `run_${i + 2}`, [[`${n}.txt`, `${n}\n`]], `ct-${i + 2}`));
      line(s, mates.map((m) => m.place));
      // The holder alone gets no verdict, two pass, three fail the test the top failed on its first run only.
      let tops = 0;
      const top = (has: Has) => has("four.txt");
      pool(s, { red: (has) => (top(has) ? ++tops === 1 : has("three.txt")), infra: (has) => !has("two.txt"),
        slow: { ms: (has) => (top(has) && tops > 1 ? 1 : 0), now: () => Date.now() } });
      const r = await s.land(head, { ...fast, landingCi: { sleep: () => new Promise<void>((done) => setTimeout(done, 1_500)) } });
      expect(tops).toBe(2);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt", "run_3: three.txt", "run_4: four.txt"]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("shorter stacks that flake once and pass when run again land, and the landing that broke the batch is named", async () => {
    // 2026-12-30 02:57: the first two stacks failed a flaky test, the third landing broke a rule, and nothing landed.
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, other: (has, run) => !w.isThree(has) && run === 1 });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // What landed is a commit CI passed: the second stack's own, on its second run.
      expect(p.calls.filter((c) => w.isTwo(hasIn(s, c.sha))).map((c) => c.again)).toEqual([false, true]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
      expect(blockers(s)).toEqual(["ct-3"]);
    } finally { s.done(); }
  }, T);

  test("a stack that fails again on what a later landing fixes never lands, whatever the whole batch passes", async () => {
    // The holder breaks one test; run_2 fixes it and breaks another. The top runs the first test green.
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: (has) => has("two.txt"), other: (has) => !has("two.txt") });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(2);
      expect(s.originMain()).toBe(w.main);
      expect(p.calls.filter((c) => !hasIn(s, c.sha)("two.txt")).length).toBe(2);
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("the same test failing in another shard on the top is the same failure: its landing is blamed, with no second run", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: (has) => has("two.txt"), job: (has) => (has("three.txt") ? "test-web.2-2" : "test-web.1-2") });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(p.calls.filter((c) => w.isTwo(hasIn(s, c.sha))).length).toBe(1);
      expect(blockers(s)).toEqual(["ct-2"]);
    } finally { s.done(); }
  }, T);

  test("a probe whose stack holds an earlier verdict asks CI again rather than reusing it", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, stale: (has) => (w.isTwo(has) ? "infra" : undefined) });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      const two = p.calls.filter((c) => w.isTwo(hasIn(s, c.sha)));
      expect(two).toEqual([{ sha: two[0].sha, again: true }]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
    } finally { s.done(); }
  }, T);

  test("a checkout that fails refuses before any step or marker: the batch's top, or the stack the split keeps", async () => {
    for (const failing of ["top", "kept"] as const) {
      const s = setup();
      try {
        s.profile("deploy");
        const w = three(s, { holder: "api/holder.ts", two: "two.txt", three: "three.txt" });
        const p = pool(s, { red: w.isThree });
        const refuses = (sha: string) => (failing === "top" ? w.isThree : w.isTwo)(hasIn(s, sha));
        const exec: Exec = (cmd, args, cwd, env) => (cmd === "git" && args[0] === "checkout" && args.includes("--detach") && refuses(args.at(-1)!)
          ? { status: 1, stdout: "", stderr: "fatal: simulated" } : s.exec(cmd, args, cwd, env));
        let steps = 0;
        const r = await s.land(w.head, { ...fast, exec, runStep: async () => { steps++; return { code: 0, output: "" }; } });
        expect(r.code).toBe(2);
        expect(r.line).toContain(failing === "top" ? "could not check out the batch's top" : "the batch's longest green stack");
        expect(steps).toBe(0);
        expect(s.originMain()).toBe(w.main);
        expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
        if (failing === "top") expect(p.asks.length).toBe(0);
      } finally { s.done(); }
    }
  }, T);
});
