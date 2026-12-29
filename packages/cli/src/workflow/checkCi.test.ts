import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkCi } from "./checkCi";
import { executeCommand } from "./commandStation";
import type { WorkflowNode } from "./types";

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

  test("taken back once the review asks for changes, unless a machine claimed it between two looks: then its verdict is told", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-ci-"));
    try {
      // A pool of one row: `free` never gets a machine; `claimed` gets one after the look that found it waiting; `lost`
      // takes the run back but its first answer never arrives; `first` and `second` share the row with another run,
      // tested from the first one's branch.
      const script = path.join(dir, "judge.ts");
      fs.writeFileSync(script, `
        import * as fs from "node:fs";
        import { checkCi } from ${JSON.stringify(path.resolve(import.meta.dir, "checkCi.ts"))};
        const [pool, log] = process.argv.slice(2);
        const note = (line: string) => fs.appendFileSync(log, line + "\\n");
        const row = { status: "requested", conclusion: null as string | null };
        let asked = false;
        const r = await checkCi({
          repository: "o/r", sha: "a".repeat(40), onto: "b".repeat(40), runId: "run_1", at: ".", log: () => {}, sleep: () => new Promise((d) => setTimeout(d, 300)),
          post: async (route, body: any) => {
            if (route.endsWith("/gate")) return { on: true, name: "ci" };
            if (route.endsWith("/request")) { asked = true; note("ask"); return { ...row }; }
            if (route.endsWith("/withdraw")) {
              if (pool === "claimed") { row.status = "in_progress"; setTimeout(() => Object.assign(row, { status: "completed", conclusion: "success" }), 1500); }
              if (pool === "first" || pool === "second") { note("left"); return { withdrawn: false, left: true, keep_branch: pool === "first" }; }
              const again = pool === "lost" && row.status === "completed";
              const withdrawn = again || row.status === "requested";
              note("withdraw " + body.landing + " " + withdrawn);
              if (withdrawn) Object.assign(row, { status: "completed", conclusion: "superseded: its run no longer needs it" });
              if (pool === "lost" && !again) throw new Error("the connection closed");
              return { withdrawn, left: withdrawn, keep_branch: false };
            }
            return { requests: asked ? [{ lane: "linux", run_kind: "landing", ...row }] : [], runs: [] };
          },
          exec: (_c, args) => { note((args.includes("--delete") ? "delete " : "push ") + args.at(-1)!.split("refs/heads/").at(-1)); return { status: 0, stdout: "", stderr: "" }; },
        });
        console.log(r.verdict);
      `);
      const run = async (pool: string, unwanted: Promise<void>) => {
        const log = path.join(dir, `${pool}.log`), context: Record<string, string> = {};
        const node = { id: "ci", type: "command", timeout: 40, script: `bun ${script} ${pool} ${log}` } as WorkflowNode;
        const outcome = await executeCommand(node, context, dir, { unwanted });
        const [pushed, ...then] = fs.readFileSync(log, "utf-8").trim().split("\n");
        return { outcome, said: context.last_error ?? "", output: context["ci.output"], branch: pushed.replace("push ", ""), then };
      };
      const [free, claimed, lost, first, second] = await Promise.all(["free", "claimed", "lost", "first", "second"].map((pool) => run(pool, Promise.resolve())));
      for (const r of [free, lost, first, second]) {
        expect(r.outcome).toBe("failure");
        expect(r.said).toContain("The pooled CI did not run: it was still queued when the review asked for changes");
      }
      // Asked for once: a run taken back is never queued again, its answer lost or not.
      expect(lost.then).toEqual(["ask", `withdraw ${lost.branch} true`, `withdraw ${lost.branch} true`, `delete ${lost.branch}`]);
      expect(first.then).toEqual(["ask", "left"]);
      expect(second.then).toEqual(["ask", "left", `delete ${second.branch}`]);
      expect(free.then).toEqual(["ask", `withdraw ${free.branch} true`, `delete ${free.branch}`]);
      expect(claimed.outcome).toBe("success");
      expect(claimed.output).toBe("green");
      expect(claimed.then).toEqual(["ask", `withdraw ${claimed.branch} false`, `delete ${claimed.branch}`]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
