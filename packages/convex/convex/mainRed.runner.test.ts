// Red main judged from codecast's own CI pool, for a repository GitHub runs no CI on. Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { noteRunnerMainRun } from "./mainRed";
import { REPO, failure, sha, world } from "./mainRed.testkit";

setDefaultTimeout(120_000);
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const CI_YML = "jobs:\n  test-cli:\n    runs-on: x\n  test-web:\n    runs-on: x\n  verify:\n    needs: [test-cli, test-web]\n";

/** The red-main world with its target deciding on the pool, and GitHub answering only the workflow file. */
async function pooled(ciWorkflow = "runner:app-ci") {
  const w = await world();
  await w.t.run(async (ctx) => {
    for (const t of await ctx.db.query("deploy_targets").collect()) await ctx.db.patch(t._id, { ci_workflow: ciWorkflow });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: w.team, repository_selection: "all" } as any);
    await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "ghs_test", expires_at: Date.now() + 3_600_000, permissions: { actions: "write" } } as any);
  });
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    if (!String(url).includes("/contents/.github/workflows/ci.yml")) throw new Error(`unexpected ${url}`);
    return Response.json({ encoding: "base64", content: btoa(CI_YML) });
  }) as any;
  /** The pool's main verdict at commit `n`: the named jobs failed, and `verify` with them. */
  const verdict = async (n: number, ...failed: string[]) => {
    const job = (name: string) => ({ name, counts: true, conclusion: failed.includes(name) || (name === "verify" && failed.length) ? "failure" : "success", seconds: 9, failing: failed.includes(name) ? [failure("parser > reads", name)] : [] });
    const jobs = [...["test-cli", "test-web.1-2", "test-web.2-2", "verify"].map(job), { name: "lint-advisory", counts: false, conclusion: "failure", seconds: 1, failing: [] }];
    const ci = { repository: REPO, workflow: "app-ci", ok: !failed.length, conclusion: failed.length ? "failure" : "success", at: 1000 + n, sha: sha(n), branch: "main", run_id: `castci-${n}` };
    const noted = await w.t.run((ctx) => noteRunnerMainRun(ctx, ci, jobs as any, w.team));
    const run = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("judgeRunner")).at(-1));
    return noted ? await w.t.action(internal.mainRed.judgeRunner, run!.args[0] as any) : null;
  };
  return { ...w, verdict, asked };
}

describe("red main from the pool's verdicts", () => {
  test("a red after a green names its commit and own jobs, never the aggregate, and the next green ends it", async () => {
    const w = await pooled();
    for (const n of [1, 2, 3]) await w.commit(n, "ana", n === 2 ? w.anaConv : undefined);
    expect(await w.verdict(1)).toBe("green");
    expect(await w.verdict(2, "test-web.1-2")).toBe("main_red");
    const [red] = await w.events("main_red");
    expect(red!.data?.main_red).toMatchObject({ culprit_sha: sha(2), culprit_exact: true, reran: false, ci_run_url: expect.stringContaining(`/ci/${REPO}/${sha(2)}`), failing: [{ job: "test-web.1-2", test: "parser > reads" }] });
    const open = await w.t.run((ctx) => ctx.db.query("main_reds").collect());
    expect(open.map((r) => r.jobs)).toEqual([[{ workflow: "app-ci", job: "test-web.1-2" }]]);
    expect(await w.briefs(w.anaConv)).toHaveLength(1);
    expect(await w.verdict(3)).toBe("green");
    expect(await w.events("main_green")).toHaveLength(1);
    // Nothing was read from Actions or rerun there.
    expect(w.asked.every((u) => u.includes("/contents/"))).toBe(true);
  });

  test("a run already noted, and a repository whose deploys the runner does not decide, are not judged", async () => {
    const w = await pooled();
    await w.commit(1, "ana");
    expect(await w.verdict(1)).toBe("green");
    expect(await w.verdict(1)).toBeNull();
    const other = await pooled("ci.yml");
    await other.commit(1, "ana");
    expect(await other.verdict(1)).toBeNull();
  });
});
