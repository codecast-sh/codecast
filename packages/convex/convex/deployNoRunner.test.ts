// A deploy whose GitHub run no runner ever took (deployDispatch.ts recordFailedRun, docs/architecture/deploys.md DP13).
// The job facts are those GitHub gave for codecast's own release cuts: runs 51067962018 (dp-7978) and 51051309640 on Dec
// 22 waited 16 minutes for a macOS runner; run 50501333779 failed in its build. Everything else is synthetic.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { noRunnerTook } from "@codecast/shared/contracts/deploys";
import { readRun, recordFailedRun, recordRun } from "./deployDispatch";
import { get, recordDeployMarker, report } from "./deploys";
import { UNTRIED_COOLOFF_MS } from "./deploySendHold";
import { processWorkflowRunEvent } from "./githubWebhooks";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

const HOUR = 3_600_000;
const neverTaken = (id: number) => ({ id, name: "build", status: "completed", conclusion: "cancelled", runner_id: 0, runner_name: "", steps: [] as unknown[] });
const NO_RUNNER = { total_count: 1, jobs: [neverTaken(157680878755)] };
const BUILD_FAILED = { total_count: 1, jobs: [{ ...neverTaken(1), conclusion: "failure", runner_id: 1000055920, steps: Array(26).fill({ name: "step" }) }] };
const SKIPPED = { ...neverTaken(2), conclusion: "skipped" };

describe("whether no runner took a failed run", () => {
  test("a job GitHub cancelled with no runner and no steps, alone or before jobs it skipped, was never taken", () => {
    expect(noRunnerTook(NO_RUNNER)).toBe(true);
    expect(noRunnerTook({ total_count: 1, jobs: [neverTaken(157623870064)] })).toBe(true);
    expect(noRunnerTook({ total_count: 2, jobs: [neverTaken(1), SKIPPED] })).toBe(true);
  });

  test("any job that started, or a job refused at its deployment gate, is a run that ran", () => {
    expect(noRunnerTook(BUILD_FAILED)).toBe(false);
    expect(noRunnerTook({ total_count: 2, jobs: [neverTaken(1), { ...neverTaken(3), conclusion: "success", runner_id: 7, steps: [{}] }] })).toBe(false);
    expect(noRunnerTook({ total_count: 1, jobs: [{ ...neverTaken(1), conclusion: "failure" }] })).toBe(false);
    expect(noRunnerTook({ total_count: 1, jobs: [SKIPPED] })).toBe(false);
  });

  test("a list that does not say is not read as either", () => {
    for (const answer of [null, {}, { total_count: 0, jobs: [] }, { total_count: 101, jobs: [neverTaken(1)] }, { total_count: 1, jobs: [{ ...neverTaken(1), status: "queued", conclusion: null }] }]) expect(noRunnerTook(answer)).toBeNull();
  });
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** cli, sent by codecast through its fallback cut: the deploy of 02 is running as GitHub run 51000. */
async function cutting(workflow: Record<string, unknown> = { fallback_workflow: "cut.yml" }) {
  const t = await seed("admin");
  Object.assign(t, { github_webhook_events: [], github_check_suites: [], pull_requests: [] });
  const ctx = ctxFor(t);
  const scheduled: Array<{ ms: number; args: any }> = [];
  ctx.scheduler = { runAfter: async (ms: number, _fn: unknown, args: any) => { scheduled.push({ ms, args }); return null; } };
  const CLI = { name: "cli", command: "cut.sh $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["cli/**"], ci_workflow: "runner:ci", ...workflow };
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [CLI], device_id: "ana-mac", root: "/repo" });
  await pushMain(t, ctx, [{ n: 1, files: ["cli/a.ts"] }], NOW - 3 * HOUR);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(1), repository: REPO, source: "m", at: NOW - 3 * HOUR + 1_000 });
  await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 2 * HOUR);
  t.commit_ci.push({ _id: "rn_2", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(2), name: "ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW, updated_at: NOW });
  const dp = (await autoDeployTargetsCore(ctx))[0].deploy!;
  const d = t.deploys.find((x) => x.short_id === dp);
  // With neither key the send ran on a machine, and its deploy names the run it printed.
  const ownSend = !workflow.fallback_workflow && !workflow.workflow;
  Object.assign(d, ownSend
    ? { status: "running", url: `https://github.com/${REPO}/actions/runs/51000`, workflow_run: "51000", sent_at: Date.now() }
    : { dispatch: { state: "sent", at: Date.now(), ...(workflow.fallback_workflow ? { workflow: "cut.yml" } : {}) } });
  const at = new Date().toISOString();
  const run = (status: string, conclusion: string | null) => ({
    action: status === "completed" ? "completed" : "in_progress",
    workflow_run: { id: 51000, check_suite_id: 9, head_sha: sha(2), head_branch: "main", path: ".github/workflows/cut.yml", event: "workflow_dispatch", run_attempt: 1, html_url: `https://github.com/${REPO}/actions/runs/51000`, display_title: `Cut release ${dp}`, name: "Cut release", run_started_at: at, created_at: at, updated_at: at, status, conclusion, pull_requests: [] },
    repository: { full_name: REPO, default_branch: "main" },
    workflow: { name: "Cut release" },
  });
  let n = 0;
  const deliver = async (payload: any) => {
    const event_id = await ctx.db.insert("github_webhook_events", { delivery_id: `d${++n}`, event_type: "workflow_run", action: payload.action, payload: JSON.stringify(payload), processed: false, created_at: 0 });
    await (processWorkflowRunEvent as any)._handler(ctx, { event_id });
  };
  const asked: string[] = [];
  /** GitHub's answers, and the action's calls back into the database. */
  const action = (jobs: () => Response, installed = true) => {
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url).replace("https://api.github.com", ""));
      if (String(url).includes("/jobs")) return jobs();
      return Response.json(String(url).includes("/actions/runs/") ? run("completed", "failure").workflow_run : { default_branch: "main" });
    }) as any;
    return {
      scheduler: ctx.scheduler,
      runQuery: async (ref: any, a: any) => (getFunctionName(ref) === "githubApp:getCachedToken" ? { token: "t", expires_at: Date.now() + 3_600_000 } : "deploy" in a ? { repository: REPO, team_id: TEAM, workflow: "cut.yml", run: "51000", sha: null, deploy: dp, since: NOW } : installed ? { installation_id: 9 } : null),
      runMutation: async (_fn: any, a: any) => (recordRun as any)._handler(ctx, a),
    };
  };
  await deliver(run("in_progress", null));
  expect(d).toMatchObject({ status: "running", workflow_run: "51000" });
  scheduled.length = 0;
  const pending = () => scheduled.filter((s) => s.args?.payload?.workflow_run && s.args.team_id);
  return { t, ctx, d, dp, run, deliver, action, asked, pending };
}

describe("a deploy whose GitHub run failed", () => {
  for (const [how, workflow] of [["a fallback cut", { fallback_workflow: "cut.yml" }], ["a target's own workflow", { workflow: "cut.yml" }]] as const) {
    test(`${how} no runner took: recorded once, saying so, and its commit is sent again`, async () => {
      const w = await cutting(workflow);
      await w.deliver(w.run("completed", "failure"));
      // Nothing is recorded, so nobody is told, until the run's jobs are read.
      expect(w.d.status).toBe("running");
      expect(w.pending()).toHaveLength(1);
      expect(await (recordFailedRun as any)._handler(w.action(() => Response.json(NO_RUNNER)), w.pending()[0].args)).toBe("no runner");
      expect(w.asked).toEqual([`/repos/${REPO}/actions/runs/51000/attempts/1/jobs?per_page=100`]);
      expect(w.d).toMatchObject({ status: "failed", no_runner: true, note: "GitHub had no runner free for Cut release: the run ended before any of its jobs started, so nothing was tried." });
      w.d.created_at = Date.now() - UNTRIED_COOLOFF_MS - 1_000;
      const out = await autoDeployTargetsCore(w.ctx);
      expect(out).toEqual([{ target: "cli", deploy: expect.any(String) }]);
      expect(w.t.deploys.find((x) => x.short_id === out[0].deploy).sha).toBe(sha(2));
    });
  }

  test("one whose job started holds its commit", async () => {
    const w = await cutting();
    await w.deliver(w.run("completed", "failure"));
    expect(await (recordFailedRun as any)._handler(w.action(() => Response.json(BUILD_FAILED)), w.pending()[0].args)).toBe("ran");
    expect(w.d).toMatchObject({ status: "failed", note: "Cut release run ended failure." });
    expect(w.d.no_runner).toBeUndefined();
    w.d.created_at = Date.now() - HOUR;
    expect(await autoDeployTargetsCore(w.ctx)).toEqual([{ target: "cli", why: `${w.dp} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("one whose jobs GitHub will not show is asked for three times, then holds its commit", async () => {
    for (const [jobs, installed] of [[() => new Response("no", { status: 502 }), true], [() => { throw new Error("socket closed"); }, true], [() => Response.json(NO_RUNNER), false]] as Array<[() => Response, boolean]>) {
      const w = await cutting();
      await w.deliver(w.run("completed", "failure"));
      for (const said of ["asked again", "asked again", "jobs unread"]) {
        expect(w.d.status).toBe("running");
        expect(await (recordFailedRun as any)._handler(w.action(jobs, installed), w.pending().at(-1)!.args)).toBe(said);
      }
      expect(w.pending()).toHaveLength(3);
      expect(w.d).toMatchObject({ status: "failed", note: "Cut release run ended failure." });
      w.d.created_at = Date.now() - HOUR;
      expect(await autoDeployTargetsCore(w.ctx)).toEqual([{ target: "cli", why: `${w.dp} failed on ${sha(2).slice(0, 7)}` }]);
    }
  });

  test("the sweep's own read of a run whose webhook was lost says the same", async () => {
    const w = await cutting();
    expect(await (readRun as any)._handler(w.action(() => Response.json(NO_RUNNER)), { deploy: w.d._id })).toBe("completed failure");
    expect(w.d).toMatchObject({ status: "failed", no_runner: true });
  });
});

// Desktop's send dispatches its workflow from a machine and names the run it made on the deploy; the target names no
// `workflow` (dp-8070, run 51166861013, Dec 22: its macOS job was cancelled after 16 minutes with no runner).
describe("a deploy whose own send recorded the GitHub run, on a target that names no workflow", () => {
  async function sent(over: Record<string, unknown> = {}) {
    const w = await cutting({});
    Object.assign(w.d, over);
    return w;
  }
  const settle = async (w: Awaited<ReturnType<typeof sent>>, jobs: unknown) => (recordFailedRun as any)._handler(w.action(() => Response.json(jobs)), w.pending()[0].args);

  test("no runner took it: the deploy says so, and its commit is sent again", async () => {
    const w = await sent();
    await w.deliver(w.run("completed", "failure"));
    expect(w.d.status).toBe("running");
    expect(w.pending()).toHaveLength(1);
    expect(await settle(w, NO_RUNNER)).toBe("no runner");
    expect(w.d).toMatchObject({ status: "failed", no_runner: true, note: "GitHub had no runner free for Cut release: the run ended before any of its jobs started, so nothing was tried." });
    w.d.created_at = Date.now() - UNTRIED_COOLOFF_MS - 1_000;
    expect(await autoDeployTargetsCore(w.ctx)).toEqual([{ target: "cli", deploy: expect.any(String) }]);
  });

  test("one that ran and failed fails the deploy and holds its commit", async () => {
    const w = await sent();
    await w.deliver(w.run("completed", "failure"));
    expect(await settle(w, BUILD_FAILED)).toBe("ran");
    expect(w.d).toMatchObject({ status: "failed", note: "Cut release run ended failure." });
    w.d.created_at = Date.now() - HOUR;
    expect(await autoDeployTargetsCore(w.ctx)).toEqual([{ target: "cli", why: `${w.dp} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("a run going or passed changes nothing: the target's live reader says when it is live", async () => {
    const w = await sent();
    const before = w.t.deploys.length;
    await w.deliver(w.run("in_progress", null));
    await w.deliver(w.run("completed", "success"));
    expect(w.d.status).toBe("running");
    expect(w.t.deploys).toHaveLength(before);
    expect(w.pending()).toEqual([]);
  });

  test("a deploy Live already gave up on is freed once its run ends with no runner, and keeps its words", async () => {
    const w = await sent({ status: "failed", note: "Stopped at Live: not recorded live within 30 minutes" });
    await w.deliver(w.run("completed", "failure"));
    await settle(w, NO_RUNNER);
    expect(w.d).toMatchObject({ status: "failed", no_runner: true, note: "Stopped at Live: not recorded live within 30 minutes" });
  });

  test("a rerun speaks for the deploy while it is open, never for one its first attempt closed", async () => {
    const rerun = (w: Awaited<ReturnType<typeof sent>>) => { const p = w.run("completed", "failure"); Object.assign(p.workflow_run, { run_attempt: 2 }); return p; };
    const open = await sent();
    await open.deliver(rerun(open));
    await settle(open, NO_RUNNER);
    expect(open.d).toMatchObject({ status: "failed", no_runner: true });
    const closed = await sent({ status: "failed", note: "Cut release run ended failure." });
    await closed.deliver(rerun(closed));
    expect(closed.pending()).toEqual([]);
    expect(closed.d.no_runner).toBeUndefined();
  });

  test("a send still running its command settles its own run", async () => {
    const w = await sent({ run_id: "wr_send" });
    w.t.workflow_runs.push({ _id: "wr_send", status: "running", node_statuses: [{ node_id: "send", status: "running" }] });
    await w.deliver(w.run("completed", "failure"));
    for (const p of w.pending()) await (recordFailedRun as any)._handler(w.action(() => Response.json(BUILD_FAILED)), p.args);
    expect(w.d.status).toBe("running");
  });

  test("the Live step's own report of no runner is kept, and a reader of the deploy sees it", async () => {
    const w = await sent();
    await (report as any)._handler(w.ctx, { api_token: TOKEN, deploy: w.dp, status: "failed", no_runner: true, note: "Stopped at Live: never got a GitHub runner" });
    expect(w.d).toMatchObject({ status: "failed", no_runner: true });
    expect(await (get as any)._handler(w.ctx, { api_token: TOKEN, ref: w.dp })).toMatchObject({ no_runner: true });
    // A report on a deploy that went live marks nothing.
    const live = await sent({ status: "live" });
    await (report as any)._handler(live.ctx, { api_token: TOKEN, deploy: live.dp, status: "failed", no_runner: true });
    expect(live.d.no_runner).toBeUndefined();
  });
});
