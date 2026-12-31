import { describe, expect, test } from "bun:test";
import { CHECK_CI_MS, checkCi, FINISH_CI_MS } from "./checkCi";

const SHA = "a".repeat(40), MAIN = "b".repeat(40);

type Row = { status: string; conclusion: string | null };
const job = (test: string, unnamed = false) => [{ name: "test-cli", conclusion: "failure", failing: unnamed ? [] : [{ file: "src/sum.test.ts", line: 3, test }] }, { name: "verify", conclusion: "failure" }];

/** A fake pool: `outcomes` are the change's runs in turn ("pending" never ends), `last` the run an earlier round left,
 *  `mainRed` a test main's own run fails. */
function pool(o: { outcomes?: string[]; last?: string; name?: string | null; mainRed?: string; off?: boolean; unnamed?: boolean } = {}) {
  const asks: any[] = [], git: string[][] = [], order: string[] = [];
  let runs = 0, clock = 0;
  let row: Row | null = o.last ? { status: "completed", conclusion: o.last } : null;
  const post = async (route: string, b: any) => {
    if (route === "/cli/ci/gate") return { on: !o.off, name: o.name === undefined ? "acme-ci" : o.name };
    if (route === "/cli/ci/request") {
      asks.push(b);
      order.push("ask");
      if (!row || b.again) {
        const c = o.outcomes?.[runs++] ?? "pending";
        row = c === "pending" ? { status: "requested", conclusion: null } : { status: "completed", conclusion: c };
      }
      return row;
    }
    if (b.sha === MAIN) return { requests: [], runs: o.mainRed ? [{ kind: "runner", run_kind: "main", conclusion: "failure", started_at: 1, jobs: job(o.mainRed, o.unnamed) }] : [] };
    return {
      requests: row ? [{ lane: "linux", run_kind: "landing", ...row }] : [],
      runs: row?.conclusion === "failure" ? [{ kind: "runner", run_kind: "landing", conclusion: "failure", started_at: 1, jobs: job("adds", o.unnamed) }] : [],
    };
  };
  const ask = () => checkCi({
    repository: "o/r", sha: SHA, onto: MAIN, runId: "run_1", at: "/x", log: () => {}, post,
    exec: (_c, args) => { git.push(args); order.push(args.includes("--delete") ? "delete" : "push"); return { status: 0, stdout: "", stderr: "" }; }, now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  return { ask, asks, git, order };
}

describe("CI beside the review", () => {
  test("the commit is judged from a branch of its own, gone after", async () => {
    const p = pool({ outcomes: ["success"] });
    expect((await p.ask()).verdict).toBe("green");
    const branch = p.asks[0].landing;
    expect(branch).toMatch(/^land-check\/run_1-\w+$/);
    expect(p.asks).toEqual([{ repository: "o/r", sha: SHA, landing: branch, run_id: "run_1" }]);
    expect(p.git.map((a) => a.slice(-1)[0])).toEqual([`${SHA}:refs/heads/${branch}`, branch]);
    expect(p.git[1]).toContain("--delete");
  });

  test("one red run is the answer, with the failing test", async () => {
    const p = pool({ outcomes: ["failure", "success"] });
    const r = await p.ask();
    expect(r.verdict).toBe("red");
    expect(r.line).toContain("src/sum.test.ts:3  adds");
    expect(p.asks).toHaveLength(1);
  });

  test("a red an earlier round left on the same commit is asked again", async () => {
    const p = pool({ last: "failure", outcomes: ["success"] });
    expect((await p.ask()).verdict).toBe("green");
    expect(p.asks.map((a) => a.again)).toEqual([true]);
    // Pushed before it is asked for: a host that takes the run at once finds the branch.
    expect(p.order).toEqual(["push", "ask", "delete"]);
  });

  test("red only where main is red too says nothing about the change", async () => {
    expect((await pool({ outcomes: ["failure"], mainRed: "adds" }).ask()).verdict).toBe("none");
    expect((await pool({ outcomes: ["failure"], mainRed: "subtracts" }).ask()).verdict).toBe("red");
    // A job that names no test may fail on main for another reason.
    expect((await pool({ outcomes: ["failure"], mainRed: "adds", unnamed: true }).ask()).verdict).toBe("red");
  });

  test("a pool that never answers, ends without a verdict or does not exist is no verdict", async () => {
    expect((await pool().ask()).verdict).toBe("none");
    expect((await pool({ outcomes: ["infra", "infra", "infra"] }).ask()).verdict).toBe("none");
    expect((await pool({ name: null }).ask()).verdict).toBe("none");
  });

  test("a run a host has started is waited for past the budget; one still queued is not", async () => {
    const at = (startsAt: number, endsAt: number) => {
      let clock = 0;
      const row = () => (clock >= endsAt ? { status: "completed", conclusion: "success" } : { status: clock >= startsAt ? "in_progress" : "requested", conclusion: null });
      let asked = false;
      return checkCi({
        repository: "o/r", sha: SHA, onto: MAIN, runId: "run_1", at: "/x", log: () => {}, now: () => clock, sleep: async (ms) => { clock += ms; },
        exec: () => ({ status: 0, stdout: "", stderr: "" }),
        post: async (route: string) => {
          if (route === "/cli/ci/gate") return { on: true, name: "acme-ci" };
          if (route === "/cli/ci/request") { asked = true; return row(); }
          return { requests: asked ? [{ lane: "linux", run_kind: "landing", ...row() }] : [], runs: [] };
        },
      }).then((r) => ({ verdict: r.verdict, clock }));
    };
    expect((await at(CHECK_CI_MS - 60_000, CHECK_CI_MS + 4 * 60_000)).verdict).toBe("green");
    expect(await at(CHECK_CI_MS + 60_000, CHECK_CI_MS + 5 * 60_000)).toEqual({ verdict: "none", clock: CHECK_CI_MS });
    // A started run that never ends is still given up on.
    expect(await at(0, Infinity)).toEqual({ verdict: "none", clock: CHECK_CI_MS + FINISH_CI_MS });
  });

  test("the pool judges a change with the landing gate off too", async () => {
    expect((await pool({ off: true, outcomes: ["success"] }).ask()).verdict).toBe("green");
    expect((await pool({ off: true }).ask()).verdict).toBe("none");
  });

  test("two asks of one run never share a branch, so neither overwrites or deletes the other's", async () => {
    const a = pool({ outcomes: ["success"] }), b = pool({ outcomes: ["success"] });
    await Promise.all([a.ask(), b.ask()]);
    expect(a.asks[0].landing).not.toBe(b.asks[0].landing);
    for (const p of [a, b]) expect(p.git.at(-1)!.slice(-1)).toEqual([p.asks[0].landing]);
  });
});
