import { describe, expect, test } from "bun:test";
import { publish } from "./deployTargets";
import { recordDeployMarker, report } from "./deploys";
import { rollback } from "./deployRollback";
import { machineStoppedSend } from "./deploySenders";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha } from "./deployTargets.testkit";

// Union's production target as it runs on its own line host: no workflow, a rollback command the machine runs.
const PROD = {
  name: "production",
  command: "./outreach/deploy.sh --sha $sha --actor $actor --no-watch",
  rollback: "./outreach/deploy.sh --rollback --sha $sha --components backend --actor $actor",
  runs: "here",
  live: { kind: "json", url: "https://api.acme.dev/health", sha_field: "gitSha" },
  policy: "auto",
  paths: [],
};

async function liveAtTwo() {
  const t = await seed();
  t.team_memberships[0].role = "admin";
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [PROD], device_id: "ana-mac", root: "/repo" });
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }, { n: 2, files: ["api/b.ts"] }, { n: 3, files: ["api/c.ts"] }], NOW - 60_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 50_000 });
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(2), repository: REPO, source: "m", at: NOW - 40_000 });
  return { t, ctx };
}

describe("rolling back a target a machine runs (DP19)", () => {
  test("pauses production and runs the target's rollback command on its machine, at the earlier deploy's sha", async () => {
    const { t, ctx } = await liveAtTwo();
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(r).toMatchObject({ target: "production", sha: sha(1), ending: "revert" });
    const rb = t.deploys.find((d: any) => d.short_id === r.deploy);
    expect(rb).toMatchObject({ status: "requested", action: "rollback", sha: sha(1), device_id: "ana-mac" });
    expect(rb.dispatch).toBeUndefined();
    expect(t.daemon_commands.at(-1)).toMatchObject({ command: "line_deploy", target_device_id: "ana-mac" });
    expect(JSON.parse(t.daemon_commands.at(-1).args)).toEqual({ deploy: r.deploy, root: "/repo" });
    expect(t.deploy_pauses.filter((p: any) => !p.lifted_at)).toHaveLength(1);
    expect(t.deploy_pauses[0]).toMatchObject({ repository: REPO, rollback: r.deploy });
  });

  test("queues behind a deploy already sending: the deploy goes on, and the rollback's Send waits for it", async () => {
    const { t, ctx } = await liveAtTwo();
    t.workflow_runs.push({ _id: "run_open", status: "running", node_statuses: [{ node_id: "send", status: "running" }] });
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "running", sha: sha(3), action: "deploy", run_id: "run_open", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(t.deploys.find((d: any) => d.short_id === r.deploy)).toMatchObject({ status: "requested", action: "rollback", sha: sha(1), waits_for: "dp-99" });
    expect(t.deploys.find((d: any) => d.short_id === "dp-99").status).toBe("running");
    expect(r.cancelled).toEqual([]);
  });

  test("cancels a deploy waiting in its Gate (sent, not rolling out), so a rollback is not held behind the gate", async () => {
    const { t, ctx } = await liveAtTwo();
    t.workflow_runs.push({ _id: "run_open", status: "running", node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "completed" }, { node_id: "gate", status: "running" }, { node_id: "rollout", status: "pending" }] });
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "running", sha: sha(3), action: "deploy", sent_at: NOW, run_id: "run_open", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(r.cancelled).toEqual(["dp-99"]);
    expect(t.deploys.find((d: any) => d.short_id === "dp-99").status).toBe("cancelled");
  });

  test("a deploy sending at the rollback is cancelled as it enters its Gate, so it never rolls out and the rollback runs", async () => {
    const { t, ctx } = await liveAtTwo();
    const run = { _id: "run_open", status: "running", node_statuses: [{ node_id: "send", status: "running" }, { node_id: "gate", status: "pending" }, { node_id: "rollout", status: "pending" }] };
    t.workflow_runs.push(run);
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "running", sha: sha(3), action: "deploy", entered: "send", run_id: "run_open", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(r.cancelled).toEqual([]);
    run.node_statuses = [{ node_id: "send", status: "completed" }, { node_id: "gate", status: "running" }, { node_id: "rollout", status: "pending" }];
    const entered = await (report as any)._handler(ctx, { api_token: TOKEN, deploy: "dp-99", status: "running", entering: "gate" });
    expect(entered.status).toBe("cancelled");
    expect(t.deploys.find((d: any) => d.short_id === "dp-99")).toMatchObject({ status: "cancelled", cancel: { why: expect.stringContaining("production paused") } });
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "running", sha: sha(1), waits_honored: true });
    const rb = await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "running", entering: "send" });
    expect(rb.status).toBe("running");
  });

  test("a pause leaves a deploy whose CLI entered Send before the runner marked it running", async () => {
    const { t, ctx } = await liveAtTwo();
    t.workflow_runs.push({ _id: "run_open", status: "running", node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "pending" }] });
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "running", sha: sha(3), action: "deploy", entered: "send", run_id: "run_open", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(r.cancelled).toEqual([]);
    expect(t.deploys.find((d: any) => d.short_id === "dp-99").status).toBe("running");
  });

  test("a CLI that does not wait is refused at its first report while the deploy before it can still push", async () => {
    const { t, ctx } = await liveAtTwo();
    t.workflow_runs.push({ _id: "run_open", status: "running", node_statuses: [{ node_id: "send", status: "running" }] });
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "running", sha: sha(3), action: "deploy", run_id: "run_open", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    const refused = await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "running", sha: sha(1) }).then(() => "", (e: Error) => e.message);
    expect(refused).toMatch(/does not wait for it: update cast/);
    // The refused runner's failed Send is not a machine that stopped it, so it is never moved to a standby to run unwaited.
    expect(machineStoppedSend(`Stopped at Send: ${refused}`)).toBeNull();
    expect(t.deploys.find((d: any) => d.short_id === r.deploy).status).toBe("requested");
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "running", sha: sha(1), waits_honored: true });
    expect(t.deploys.find((d: any) => d.short_id === r.deploy).status).toBe("running");
  });

  test("cancels a deploy that has not begun sending, so it never goes out after the rollback", async () => {
    const { t, ctx } = await liveAtTwo();
    t.deploys.push({ _id: "dp_open", short_id: "dp-99", workspace: WS, team_id: TEAM, target: "production", repository: REPO, status: "requested", sha: sha(3), action: "deploy", created_at: NOW, updated_at: NOW, carries: [], event_ids: [] });
    const r = await (rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    expect(r.cancelled).toEqual(["dp-99"]);
    expect(t.deploys.find((d: any) => d.short_id === "dp-99")).toMatchObject({ status: "cancelled", cancel: { why: "rolled back: drill" } });
    expect(t.deploys.find((d: any) => d.short_id === r.deploy).status).toBe("requested");
  });

  test("a target with neither a workflow nor a rollback command still cannot be rolled back", async () => {
    const { t, ctx } = await liveAtTwo();
    t.deploy_targets[0].rollback = undefined;
    await expect((rollback as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, reason: "drill" })).rejects.toThrow(/cannot send a rollback/);
  });
});
