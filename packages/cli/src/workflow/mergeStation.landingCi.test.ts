import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { T, setup } from "./mergeStation.testkit";

// `cast ship land` with the repository's landing gate on (landingCi.ts): only a tip the CI pool passed as a landing run
// lands, judged before any before-merge step goes out; red twice is exit 7 with the brief; a pool that ends a run
// without a verdict is asked again; a pool that gives none lets the lease go with nothing pushed, the run's place kept.

delete process.env.task_id;

type Pool = { asks: any[]; branchSeen: boolean[] };

/** A fake pool whose runs of the tip end, in turn, as `outcomes` ("pending" never ends). */
function pool(s: ReturnType<typeof setup>, outcomes: string[], note?: string): Pool {
  const out: Pool = { asks: [], branchSeen: [] };
  let runs = 0;
  let current: { status: string; conclusion: string | null } | null = null;
  const branchOnOrigin = () => spawnSync("git", ["--git-dir", s.origin, "rev-parse", "-q", "--verify", "refs/heads/land/run_1"], { encoding: "utf-8" }).status === 0;
  s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
  s.answers["/cli/ci/request"] = (b) => {
    out.asks.push(b);
    out.branchSeen.push(branchOnOrigin());
    if (!current || b.again) {
      const c = outcomes[runs++] ?? "pending";
      current = c === "pending" ? { status: "requested", conclusion: null } : { status: "completed", conclusion: c };
    }
    return { requested: true, ...current, lease: { sha: b.sha, landing: b.landing, lane: "linux" } };
  };
  s.answers["/cli/ci/show"] = () => ({
    requests: current ? [{ lane: "linux", run_kind: "landing", landing: "land/run_1", ...current }] : [],
    runs: current?.conclusion === "failure"
      ? [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: "failure", started_at: runs,
        jobs: [{ name: "test-cli", conclusion: "failure", counts: true, ...(note ? { note } : {}), failing: [{ file: "src/sum.test.ts", line: 3, test: "adds", assertion: "expected 2, got 3" }] }] }]
      : [],
  });
  return out;
}

const fast = { landingCi: { sleep: async () => {}, budgetMs: 25 * 60_000 } };

describe("cast ship land with the landing gate on", () => {
  test("the rebased tip goes to CI on a landing branch and lands once it passes; the branch is gone after", async () => {
    const s = setup();
    try {
      const p = pool(s, ["success"]);
      const head = s.branch("feature.txt", "new\n");
      const theirs = s.advanceMain("other.txt", "theirs\n");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "fetch", "-q", "origin")).toBe("");
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      // CI ran on exactly the sha that landed, from a branch of the repository's own.
      // Asked as its run, so the pool serves the lease holder first (ciLeases.pending).
      expect(p.asks).toEqual([{ repository: "o/r", sha: r.line, landing: "land/run_1", run_id: "run_1" }]);
      expect(p.branchSeen).toEqual([true]);
      expect(spawnSync("git", ["--git-dir", s.origin, "rev-parse", "-q", "--verify", "refs/heads/land/run_1"]).status).not.toBe(0);
    } finally { s.done(); }
  }, T);

  test("red twice: exit 7 with the failing test in the brief, nothing pushed and no before-merge step run", async () => {
    const s = setup();
    try {
      s.profile(`touch ${join(s.root, "deployed")}`);
      const main = s.main();
      const p = pool(s, ["failure", "failure"]);
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head, fast);
      expect(r.code).toBe(7);
      expect(r.line).toContain("CI (acme-ci) failed twice");
      expect(r.line).toContain("src/sum.test.ts:3  adds: expected 2, got 3");
      expect(r.line).toContain("nothing landed");
      expect(s.originMain()).toBe(main);
      expect(existsSync(join(s.root, "deployed"))).toBe(false);
      expect(p.asks.map((a) => a.again === true)).toEqual([false, true]);
    } finally { s.done(); }
  }, T);

  // chg-166, 2027-01-01: a guard failed in both runs of its job, and a second whole run held the line 7 minutes more.
  test("red on a test that failed again in its job's own second run: exit 7 after that one run; on one that only says what passed again, CI runs once more", async () => {
    for (const [note, asks] of [["Unit tests: failed; failed again when run once more: src/sum.test.ts > adds", 1], ["Unit tests: failed; flaky, passed when run again: src/other.test.ts", 2]] as const) {
      const s = setup();
      try {
        const main = s.main();
        const p = pool(s, ["failure", "failure"], note);
        const r = await s.land(s.branch("feature.txt", "new\n"), fast);
        expect(r.code).toBe(7);
        expect(r.line).toContain("src/sum.test.ts:3  adds: expected 2, got 3");
        expect(s.originMain()).toBe(main);
        expect(p.asks.length).toBe(asks);
      } finally { s.done(); }
    }
  }, T);

  test("red then green lands, and says the test is flaky", async () => {
    const s = setup();
    try {
      pool(s, ["failure", "success"]);
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.logged.some((l) => l.includes("flaky") && l.includes("src/sum.test.ts"))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a run that ends infra or refused is no verdict: the pool is asked again, and no brief goes to the session", async () => {
    const s = setup();
    try {
      const p = pool(s, ["infra", "refused", "success"]);
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(p.asks.length).toBe(3);
    } finally { s.done(); }
  }, T);

  /** A lease that queues a second token while the first holds it, as the server does (convex repoLeases.ts). */
  function lease(s: ReturnType<typeof setup>) {
    let holder: string | null = null;
    s.answers["/cli/repo-lease"] = (b) => {
      if (b.op === "release") { const mine = holder === b.token; if (mine) holder = null; return { released: mine }; }
      if (!holder || holder === b.token) { holder = b.token; return { held: true, expires_at: Date.now() + 600_000 }; }
      return { held: false, holder: "the landing ahead", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 };
    };
    return (op: string) => s.posts.filter((x) => x.path === "/cli/repo-lease" && x.body.op === op).map((x) => x.body.token);
  }

  test("a pool that keeps ending without a verdict: exit 4, never 7; the lease goes to the next in line and the run keeps a place, three turns in a row at most", async () => {
    const s = setup();
    try {
      const main = s.main();
      const asked = lease(s);
      const head = s.branch("feature.txt", "new\n");
      const tokenFile = join(s.runDir, "merge-lease-token");
      for (const turn of [1, 2]) {
        pool(s, ["infra", "not_triggered", "infra"]);
        const r = await s.land(head, fast);
        expect(r.code).toBe(4);
        expect(r.line).toContain("the CI pool (acme-ci) ended 3 runs");
        expect(r.line).toContain(`keeps its place in line (${turn} of 3 turns with no verdict)`);
        expect(s.originMain()).toBe(main);
        // A new place was asked for before the held lease went out, and the next visit asks with it.
        const [held, place] = asked("take").slice(-2);
        expect(place).not.toBe(held);
        expect(asked("release").at(-1)).toBe(held);
        expect(readFileSync(tokenFile, "utf-8")).toBe(place);
      }
      pool(s, ["infra", "infra", "infra"]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(2);
      expect(r.line).toContain("the CI pool gave no verdict on 3 turns in a row at the lease");
      expect(r.line).toContain("acme-ci");
      expect(existsSync(tokenFile)).toBe(false);
      expect(s.casts()).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a verdict starts the count of turns with no verdict again", async () => {
    const s = setup();
    try {
      lease(s);
      const head = s.branch("feature.txt", "new\n");
      pool(s, ["infra", "infra", "infra"]);
      expect((await s.land(head, fast)).code).toBe(4);
      pool(s, ["infra", "infra", "infra"]);
      expect((await s.land(head, fast)).line).toContain("(2 of 3 turns with no verdict)");
      pool(s, ["success"]);
      expect((await s.land(head, fast)).code).toBe(0);
      expect(existsSync(join(s.runDir, "landing-pool-holds"))).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a pool that never answers: past the budget nothing lands and the lease is released", async () => {
    const s = setup();
    try {
      const main = s.main();
      pool(s, ["pending"]);
      let clock = 0;
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head, { landingCi: { sleep: async () => { clock += 60_000; }, now: () => clock, budgetMs: 25 * 60_000 } });
      expect(r.code).toBe(4);
      expect(r.line).toContain("did not answer");
      expect(s.originMain()).toBe(main);
      expect(s.posts.some((x) => x.path === "/cli/repo-lease" && x.body.op === "release")).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a tip CI already passed (a main run of the same sha) lands without asking the pool", async () => {
    const s = setup();
    try {
      const p = pool(s, []);
      const head = s.branch("feature.txt", "new\n");
      s.answers["/cli/ci/show"] = () => ({ requests: [], runs: [{ kind: "runner", run_kind: "main", name: "acme-ci", status: "completed", conclusion: "success" }] });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(p.asks).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("another runner's pass, or a landing run that failed, is not a pass", async () => {
    const s = setup();
    try {
      pool(s, ["success"]);
      const head = s.branch("feature.txt", "new\n");
      const { passed } = await import("./landingCi");
      expect(passed({ runs: [{ kind: "runner", name: "other-ci", status: "completed", conclusion: "success" }] }, "acme-ci")).toBe(false);
      expect(passed({ requests: [{ lane: "linux", run_kind: "landing", status: "completed", conclusion: "failure" }] }, "acme-ci")).toBe(false);
      expect(passed({ requests: [{ lane: "darwin", run_kind: "landing", status: "completed", conclusion: "success" }] }, "acme-ci")).toBe(false);
      expect((await s.land(head, fast)).code).toBe(0);
    } finally { s.done(); }
  }, T);

  test("gate off, or a backend with no gate route: lands with no CI asked", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      s.answers["/cli/ci/gate"] = () => { throw new Error("The server has no /cli/ci/gate route; update it"); };
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.posts.some((x) => x.path === "/cli/ci/request")).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a gate that cannot be read refuses: nothing lands", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      s.answers["/cli/ci/gate"] = () => { throw new Error("fetch failed"); };
      const r = await s.land(head, fast);
      expect(r.code).toBe(2);
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);
});
