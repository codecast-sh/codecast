import { describe, expect, test } from "bun:test";
import { publish } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { nextCore, settle } from "./deployDispatch";
import { recordWorkflowRunDeploy } from "./deployTargetsCi";
import { rollback } from "./deployRollback";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha } from "./deployTargets.testkit";

const PROD = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "press", paths: [], workflow: "deploy.yml", rollback_inputs: { components: "backend" } };

describe("repro", () => {
  test("rollback run", async () => {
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
    console.log("rb", JSON.stringify(rb));
    expect(await nextCore(ctx, WS, "production")).toEqual({ sending: r.deploy });
    await (settle as any)._handler(ctx, { deploy: rb._id, outcome: "sent" });
    const payload = {
      action: "requested",
      workflow_run: { id: 49761828969, head_sha: sha(3), head_branch: "main", path: ".github/workflows/deploy.yml", event: "workflow_dispatch", run_attempt: 1, html_url: `https://github.com/Union-AI/union-mobile/actions/runs/49761828969`, display_title: `Deploy ${sha(1)} for Jason`, name: "Deploy", run_started_at: new Date(NOW).toISOString(), created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString(), status: "queued", conclusion: null, actor: { login: "codecast-sh[bot]" }, triggering_actor: { login: "codecast-sh[bot]" } },
      repository: { full_name: REPO, default_branch: "main" },
      workflow: { name: "Deploy" },
    };
    scheduled.length = 0;
    const out = await recordWorkflowRunDeploy(ctx, payload);
    console.log(out, t.deploys.map((d) => [d.short_id, d.status, d.sha?.slice(0, 6), d.workflow_run, d.action]), scheduled);
    expect(out).toEqual([r.deploy]);
  });
});
