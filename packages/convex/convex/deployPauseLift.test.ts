import { beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { internal } from "./_generated/api";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { lift, pause } from "./deployPause";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// Lifting production's pause runs the auto-deploy check at once. Union's production was paused 13:12–14:15 on Dec 18
// while two green commits waited; the lift scheduled nothing, so they went out only at the cron's next pass (dp-6946,
// 14:18:30). Synthetic data only.

const AUTO = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ci_workflow: "runner:union-ci" };
const as = { api_token: TOKEN, team_id: TEAM, repository: REPO };

describe("lifting production's pause", () => {
  test("runs the auto-deploy check now, so a green commit held by the pause goes without waiting for the cron", async () => {
    const t = await seed();
    t.team_memberships[0].role = "admin";
    const ctx = ctxFor(t);
    const checks: unknown[] = [];
    ctx.scheduler.runAfter = async (_ms: number, ref: any, args: unknown) => {
      if (getFunctionName(ref) === getFunctionName(internal.deployTargets.autoDeployTargets)) checks.push(args);
      return null;
    };
    await (publish as any)._handler(ctx, { ...as, targets: [AUTO], device_id: "ana-mac", root: "/repo" });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 3_600_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 3_500_000 });
    await (pause as any)._handler(ctx, { ...as, reason: "market-agent wake window" });
    // A commit lands and our runner passes it on main while the pause stands: the check holds it.
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 60_000);
    t.commit_ci.push({ _id: "rn_2", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(2), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW - 50_000, updated_at: NOW });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: "production is paused" }]);
    // The reason is kept on the target, where `cast line deploy targets` reads it, and goes once a pass gives none.
    expect(t.deploy_targets[0].auto_held).toMatchObject({ why: "production is paused" });

    checks.length = 0;
    expect(await (lift as any)._handler(ctx, as)).toEqual({ lifted: true, repository: REPO });
    expect(checks).toEqual([{ repository: REPO }]);
    expect(await autoDeployTargetsCore(ctx, REPO)).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploy_targets[0].auto_held).toBeUndefined();
    expect(t.deploys.find((d) => d.trigger === "schedule")).toMatchObject({ sha: sha(2), status: "requested" });
  });
  test("a target published as no longer automatic drops what the automatic deploy last said", async () => {
    const t = await seed("admin");
    const ctx = ctxFor(t);
    await (publish as any)._handler(ctx, { ...as, targets: [AUTO], device_id: "ana-mac", root: "/repo" });
    t.deploy_targets[0].auto_held = { why: "production is paused", at: NOW };
    await (publish as any)._handler(ctx, { ...as, targets: [AUTO], device_id: "ana-mac", root: "/repo" });
    expect(t.deploy_targets[0].auto_held).toBeDefined();
    await (publish as any)._handler(ctx, { ...as, targets: [{ ...AUTO, policy: "press" }], device_id: "ana-mac", root: "/repo" });
    expect(t.deploy_targets[0].auto_held).toBeUndefined();
  });
});
