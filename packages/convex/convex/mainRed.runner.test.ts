// Red main judged from codecast's own CI pool, for a repository GitHub runs no CI on. Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { noteRunnerMainRun } from "./mainRedRunner";
import { REPO, failure, sha, world } from "./mainRed.testkit";
import { dropScheduled } from "./scheduled.testkit";

setDefaultTimeout(120_000);
const realFetch = globalThis.fetch;
const opened: any[] = [];
afterEach(async () => {
  for (const t of opened.splice(0)) await dropScheduled(t);
  globalThis.fetch = realFetch;
});

const CI_YML = "jobs:\n  test-cli:\n    runs-on: x\n  test-web:\n    runs-on: x\n  verify:\n    needs: [test-cli, test-web]\n";

/** The red-main world with its target deciding on the pool, and GitHub answering only the workflow file. */
async function pooled(ciWorkflow = "runner:app-ci") {
  const w = await world();
  opened.push(w.t);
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
    return noted ? await w.t.action(internal.mainRedRunner.judgeRunner, run!.args[0] as any) : null;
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

  /** A push lease on commit `n`, as the pool holds it. */
  const lease = (w: Awaited<ReturnType<typeof pooled>>, n: number, status: "queued" | "running" | "done", o: { before?: number; parent?: number } = {}) =>
    w.t.run((ctx) => ctx.db.insert("ci_leases", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: sha(n), lane: "linux", event: "push", status, attempts: 1, queued_at: 1, updated_at: 1, ...(o.before ? { before: sha(o.before) } : {}), ...(o.parent ? { parent: sha(o.parent) } : {}) }));

  test("a red waits for an older commit still running on the pool, then blames the one that broke it", async () => {
    const w = await pooled();
    for (const n of [1, 2, 3]) await w.commit(n, "ana", undefined, { mainAt: Date.now() - 60_000 + n });
    await w.verdict(1);
    await lease(w, 2, "running", { before: 1 });
    await lease(w, 3, "running", { before: 2 });
    expect(await w.verdict(3, "test-cli")).toBe("held");
    expect(await w.events("main_red")).toHaveLength(0);
    expect(await w.verdict(2, "test-cli")).toBe("main_red");
    const reds = await w.t.run((ctx) => ctx.db.query("main_reds").collect());
    expect(reds.map((r) => [r.payload.culprit_sha, r.payload.culprit_exact, r.payload.red_shas])).toEqual([[sha(2), true, [sha(2), sha(3)]]]);
  });

  test("a queued commit the red run stood in for is not waited on; one it did not is", async () => {
    for (const [parent, before, decision] of [[2, 1, "main_red"], [undefined, 2, "held"]] as const) {
      const w = await pooled();
      for (const n of [1, 2, 3]) await w.commit(n, "ana", undefined, { mainAt: Date.now() - 60_000 + n });
      await w.verdict(1);
      await lease(w, 2, "queued", { before: 1 });
      await lease(w, 3, "running", { before, ...(parent ? { parent } : {}) });
      expect(await w.verdict(3, "test-cli")).toBe(decision);
    }
  });

  test("a run whose judge never settled it is judged again, and lost after that", async () => {
    const w = await pooled();
    await w.commit(1, "ana");
    const ci = { repository: REPO, workflow: "app-ci", ok: true, conclusion: "success", at: 1001, sha: sha(1), branch: "main", run_id: "castci-x" };
    await w.t.run((ctx) => noteRunnerMainRun(ctx, ci, [], w.team));
    const jobs = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("mainRedRunner")).map((f) => [f.name.split(":")[1], Math.round((f.scheduledTime - f._creationTime) / 60_000) + 0]));
    expect(jobs).toEqual([["judgeRunner", 0], ["judgeRunner", 5], ["judgeRunner", 20], ["loseUnjudged", 45]]);
    // The first judge settles it before it is put back, so nothing races the last step.
    await new Promise((r) => setTimeout(r, 0));
    await w.t.finishInProgressScheduledFunctions();
    const run = (await w.t.run((ctx) => ctx.db.query("main_ci_runs").first()))!;
    expect(run.state).not.toBe("judging");
    await w.t.run((ctx) => ctx.db.patch(run._id, { state: "judging" }));
    await w.t.mutation(internal.mainRedRunner.loseUnjudged, { run: run._id });
    expect((await w.t.run((ctx) => ctx.db.get(run._id)))!.state).toBe("lost");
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
