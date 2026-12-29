import { describe, expect, test } from "bun:test";
import { checkCi } from "./checkCi";

const SHA = "a".repeat(40), MAIN = "b".repeat(40);

type Row = { status: string; conclusion: string | null };
const job = (test: string) => [{ name: "test-cli", conclusion: "failure", failing: [{ file: "src/sum.test.ts", line: 3, test }] }];

/** A fake pool: `outcomes` are the change's runs in turn ("pending" never ends), `last` the run an earlier round left,
 *  `mainRed` a test main's own run fails. */
function pool(o: { outcomes?: string[]; last?: string; name?: string | null; mainRed?: string } = {}) {
  const asks: any[] = [], git: string[][] = [];
  let runs = 0, clock = 0;
  let row: Row | null = o.last ? { status: "completed", conclusion: o.last } : null;
  const post = async (route: string, b: any) => {
    if (route === "/cli/ci/gate") return { on: false, name: o.name === undefined ? "acme-ci" : o.name };
    if (route === "/cli/ci/request") {
      asks.push(b);
      if (!row || b.again) {
        const c = o.outcomes?.[runs++] ?? "pending";
        row = c === "pending" ? { status: "requested", conclusion: null } : { status: "completed", conclusion: c };
      }
      return row;
    }
    if (b.sha === MAIN) return { requests: [], runs: o.mainRed ? [{ kind: "runner", run_kind: "main", conclusion: "failure", started_at: 1, jobs: job(o.mainRed) }] : [] };
    return {
      requests: row ? [{ lane: "linux", run_kind: "landing", ...row }] : [],
      runs: row?.conclusion === "failure" ? [{ kind: "runner", run_kind: "landing", conclusion: "failure", started_at: 1, jobs: job("adds") }] : [],
    };
  };
  const ask = () => checkCi({
    repository: "o/r", sha: SHA, onto: MAIN, branch: "land-check/run_1", runId: "run_1", at: "/x", log: () => {}, post,
    exec: (_c, args) => { git.push(args); return { status: 0, stdout: "", stderr: "" }; }, now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  return { ask, asks, git };
}

describe("CI beside the review", () => {
  test("the commit is judged from a branch of its own, gone after", async () => {
    const p = pool({ outcomes: ["success"] });
    expect((await p.ask()).verdict).toBe("green");
    expect(p.asks).toEqual([{ repository: "o/r", sha: SHA, landing: "land-check/run_1", run_id: "run_1" }]);
    expect(p.git.map((a) => a.slice(-1)[0])).toEqual([`${SHA}:refs/heads/land-check/run_1`, "land-check/run_1"]);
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
    expect(p.asks[0].again).toBe(true);
  });

  test("red only where main is red too says nothing about the change", async () => {
    expect((await pool({ outcomes: ["failure"], mainRed: "adds" }).ask()).verdict).toBe("none");
    expect((await pool({ outcomes: ["failure"], mainRed: "subtracts" }).ask()).verdict).toBe("red");
  });

  test("a pool that never answers, ends without a verdict or does not exist is no verdict", async () => {
    expect((await pool().ask()).verdict).toBe("none");
    expect((await pool({ outcomes: ["infra", "infra", "infra"] }).ask()).verdict).toBe("none");
    expect((await pool({ name: null }).ask()).verdict).toBe("none");
  });
});
