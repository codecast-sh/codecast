import { beforeEach, describe, expect, test } from "bun:test";
import { publish } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { cancelIfPaused, nextCore, settle } from "./deployDispatch";
import { recordWorkflowRunDeploy } from "./deployTargetsCi";
import { rollback } from "./deployRollback";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// Union's production target, as its deploy.toml publishes it: sent only through codecast's GitHub app.
const PROD = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "press", paths: [], workflow: "deploy.yml", rollback_inputs: { components: "backend" } };

/** Production paused by a rollback to sha(1), its deploy dispatched to GitHub (the Dec 16 drill, dp-6209). */
async function rolledBackAndSent() {
  const t = await seed();
  t.team_memberships[0].role = "admin";
  const scheduled: Array<{ fn: string; args: any }> = [];
  const ctx = { ...ctxFor(t), scheduler: { runAfter: async (_ms: number, fn: any, args: any) => { scheduled.push({ fn: String(fn?.[Symbol.for("functionName")] ?? fn), args }); return null; } } } as any;
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [PROD] });
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }, { n: 2, files: ["api/b.ts"] }, { n: 3, files: ["api/c.ts"] }], NOW - 60_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 50_000 });
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(2), repository: REPO, source: "m", at: NOW - 40_000 });
  const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
  const rb = t.deploys.find((x) => x.short_id === r.deploy);
  expect(await nextCore(ctx, WS, "production")).toEqual({ sending: r.deploy });
  await (settle as any)._handler(ctx, { deploy: rb._id, outcome: "sent" });
  scheduled.length = 0;
  return { t, ctx, scheduled, rb };
}

/** A workflow_run delivery for the dispatched run: on main's head (sha(3)), started just before the send settled. */
const delivery = (title: string, status: string) => ({
  action: status === "queued" ? "requested" : "in_progress",
  workflow_run: {
    id: 49761828969, head_sha: sha(3), head_branch: "main", path: ".github/workflows/deploy.yml", event: "workflow_dispatch", run_attempt: 1,
    html_url: `https://github.com/${REPO}/actions/runs/49761828969`, display_title: title, name: title,
    run_started_at: new Date(NOW - 1_000).toISOString(), created_at: new Date(NOW - 1_000).toISOString(), updated_at: new Date(NOW).toISOString(),
    status, conclusion: null, actor: { login: "codecast-sh[bot]" }, triggering_actor: { login: "codecast-sh[bot]" },
  },
  repository: { full_name: REPO, default_branch: "main" },
  workflow: { name: "Deploy" },
});
const cancels = (scheduled: Array<{ args: any }>) => scheduled.filter((c) => c.args?.why);

describe("a rollback's dispatched run lands on the rollback (DP18, DP19)", () => {
  test("GitHub's first delivery, before it fills in the run-name, still finishes the rollback and is not cancelled by its pause", async () => {
    const { t, ctx, scheduled, rb } = await rolledBackAndSent();
    // The requested delivery names only main's head: the run-name that names the rollback's commit is not filled in yet.
    expect(await recordWorkflowRunDeploy(ctx, delivery("Deploy", "queued"))).toEqual([rb.short_id]);
    expect(rb).toMatchObject({ status: "running", workflow_run: "49761828969", sha: sha(1), action: "rollback" });
    // The next delivery's run-name names the rollback's commit: the same deploy, still at its own sha.
    expect(await recordWorkflowRunDeploy(ctx, delivery(`Deploy ${sha(1)} for Jason`, "in_progress"))).toEqual([rb.short_id]);
    expect(rb.sha).toBe(sha(1));
    expect(t.deploys.filter((x) => x.target === "production")).toHaveLength(3);
    expect(cancels(scheduled)).toEqual([]);
  });

  test("a delivery that already names the rollback's commit lands on it too", async () => {
    const { ctx, scheduled, rb } = await rolledBackAndSent();
    expect(await recordWorkflowRunDeploy(ctx, delivery(`Deploy ${sha(1)} for Jason`, "queued"))).toEqual([rb.short_id]);
    expect(cancels(scheduled)).toEqual([]);
  });

  test("a dispatched run whose name names another commit is a deploy of its own, and the pause stops it", async () => {
    const { t, ctx, scheduled, rb } = await rolledBackAndSent();
    const [other] = await recordWorkflowRunDeploy(ctx, delivery(`Deploy ${sha(2)} for Bo`, "queued"));
    expect(other).not.toBe(rb.short_id);
    expect(rb).toMatchObject({ status: "requested" });
    expect(rb.workflow_run).toBeUndefined();
    expect(cancels(scheduled).map((c) => c.args.deploy)).toEqual([t.deploys.find((x) => x.short_id === other)._id]);
  });

  test("a run carrying the open rollback's commit is never cancelled by its pause, whichever deploy it landed on", async () => {
    const { t, ctx, scheduled } = await rolledBackAndSent();
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "github: Deploy", workflow_run: "91", url: `https://github.com/${REPO}/actions/runs/91`, status: "running", ship_run: "run_x" as any, at: NOW });
    const stray = t.deploys.find((x) => x.workflow_run === "91");
    expect(await cancelIfPaused(ctx, stray.short_id)).toBe(false);
    expect(cancels(scheduled)).toEqual([]);
  });
});
