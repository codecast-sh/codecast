import { beforeEach, describe, expect, test } from "bun:test";
import { publish, request, view } from "./deployTargets";
import { recordDeployMarker, report } from "./deploys";
import { rollback } from "./deployRollback";
import { machineStoppedSend, sweepUnclaimedSends, UNCLAIMED_MS } from "./deploySenders";
import { BO, BO_TOKEN, ME, NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, viewOf, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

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

// Union's production runs on its line hosts, which are not the person rolling back's (drill ct-100367, 2026-12-18: the
// pause stood, and the rollback from a laptop was refused as "not yours"). Ana owns and publishes from the line hosts;
// Bo, a team admin, rolls back from his own laptop.
describe("a pause holder rolls back a target that runs on someone else's line host", () => {
  const PRIMARY = "aaaa1111c0ffee01";
  const STANDBY = "bbbb2222c0ffee02";
  const ON_HOSTS = { ...PROD, machine: "aaaa1111", standby: ["bbbb2222"] };
  const NO_ROOM = "Stopped at Send: device short of memory: could not make worktree deploy-production in time.";

  async function hosts(boRole: "admin" | "member" = "admin") {
    const t = await seed();
    t.team_memberships.find((m: any) => m.user_id === BO).role = boRole;
    t.devices.push(
      { _id: "dev_l3", user_id: ME, device_id: PRIMARY, label: "Linux - union-line-3", last_seen: NOW },
      { _id: "dev_l5", user_id: ME, device_id: STANDBY, label: "Linux - union-line-5", last_seen: NOW },
    );
    const ctx = ctxFor(t);
    for (const [device, root] of [[PRIMARY, "/srv/l3"], [STANDBY, "/srv/l5"]]) await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [ON_HOSTS], device_id: device, root });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }, { n: 2, files: ["api/b.ts"] }], NOW - 60_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 50_000 });
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(2), repository: REPO, source: "m", at: NOW - 40_000 });
    return { t, ctx };
  }
  const commandOf = (t: Record<string, any[]>, d: any) => t.daemon_commands.find((c: any) => c._id === d.send_command);

  test("it is queued on the publishing host as that host's owner, recorded as the asker's rollback of the earlier deploy", async () => {
    const { t, ctx } = await hosts();
    const before = t.deploys.length;
    const r = await (rollback as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    const rb = t.deploys.find((d: any) => d.short_id === r.deploy);
    const back = t.deploys.find((d: any) => d.sha === sha(1) && d.action !== "rollback");
    expect(rb).toMatchObject({ status: "requested", action: "rollback", rollback_of: back.short_id, sha: sha(1), previous_sha: sha(2), device_id: PRIMARY, started_by: { user_id: BO, name: "Bo" } });
    expect(commandOf(t, rb)).toMatchObject({ command: "line_deploy", user_id: ME, target_device_id: PRIMARY });
    expect(JSON.parse(commandOf(t, rb).args)).toEqual({ deploy: r.deploy, root: "/srv/l3" });
    // The host's runner reports on that same row, and it goes live as the rollback: no deploy row of its own.
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "running", sha: sha(1), device_id: PRIMARY });
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "live", sha: sha(1), device_id: PRIMARY });
    expect(t.deploys.length).toBe(before + 1);
    expect(t.deploys.find((d: any) => d.short_id === r.deploy)).toMatchObject({ status: "live", action: "rollback", rollback_of: back.short_id });
  });

  test("a host too busy to send it moves it to the standby, still as the host's owner", async () => {
    const { t, ctx } = await hosts();
    const r = await (rollback as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    const moved = await (report as any)._handler(ctx, { api_token: TOKEN, deploy: r.deploy, status: "failed", note: NO_ROOM, device_id: PRIMARY });
    expect(moved).toMatchObject({ status: "requested", moved_to: "union-line-5" });
    const rb = t.deploys.find((d: any) => d.short_id === r.deploy);
    expect(rb).toMatchObject({ status: "requested", action: "rollback", device_id: STANDBY });
    expect(commandOf(t, rb)).toMatchObject({ command: "line_deploy", user_id: ME, target_device_id: STANDBY });
  });

  test("a host that is down (nothing picks the send up) moves it to the standby", async () => {
    const { t, ctx } = await hosts();
    const r = await (rollback as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, repository: REPO, reason: "drill" });
    const rb = t.deploys.find((d: any) => d.short_id === r.deploy);
    rb.created_at = Date.now() - UNCLAIMED_MS - 1000;
    expect((await (sweepUnclaimedSends as any)._handler(ctx, {})).moved).toEqual([`${r.deploy} to union-line-5`]);
    expect(commandOf(t, rb)).toMatchObject({ user_id: ME, target_device_id: STANDBY });
  });

  test("can_rollback says what is accepted: the pause holder and the host's owner yes, anyone else no", async () => {
    const asBo = async (ctx: any) => (await (view as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, target: "production" })).targets[0];
    const ways = (row: any) => [row.can_rollback, row.can_rollback_unpaused];
    const admin = await hosts("admin");
    // Bo holds the pause: codecast's rollback is his, the host's own command sent plainly (unpaused) is not.
    expect(ways(await asBo(admin.ctx))).toEqual([true, false]);
    await expect((request as any)._handler(admin.ctx, { api_token: BO_TOKEN, team_id: TEAM, target: "production", action: "rollback" })).rejects.toThrow(/runs on the machine that published it/);
    const member = await hosts("member");
    // Ana holds no pause, but the hosts are hers: their own rollback command is hers to send.
    expect(ways((await viewOf(member.ctx, "production"))[0])).toEqual([true, true]);
    expect(ways(await asBo(member.ctx))).toEqual([false, false]);
    // What Bo, a member who holds no pause, is refused: codecast's rollback, and the host's own command sent as him.
    await expect((rollback as any)._handler(member.ctx, { api_token: BO_TOKEN, team_id: TEAM, repository: REPO, reason: "drill" })).rejects.toThrow(/held by/);
    await expect((request as any)._handler(member.ctx, { api_token: BO_TOKEN, team_id: TEAM, target: "production", action: "rollback" })).rejects.toThrow(/runs on the machine that published it/);
    expect(member.t.daemon_commands.filter((c: any) => c.command === "line_deploy")).toEqual([]);
  });
});
