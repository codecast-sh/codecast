// Work a team hands to a machine goes only to the machines of people who are on the team now: extracting its moments,
// reviewing them, tracing its main at night and sending its deploys. Leaving a team ends all of it, whatever the
// person published while they were on it. Synthetic data only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { JUDGE, T0, TOKEN, setup, stubs } from "./moments.testkit";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { rollback } from "./deployRollback";
import { recordDeployMarker } from "./deploys";
import { moveStoppedSend, sweepUnclaimedSends } from "./deploySenders";
import { BO, BO_TOKEN, ME, NOW, REPO, TEAM, TOKEN as DEPLOY_TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

const EXTRACTOR = { kind: "conversation", path: ".codecast/moments/conversation.ts", version: "b".repeat(40), quiet_ms: 5 * 60_000, timeout_ms: 30_000 };

const leave = (t: any) => t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) await ctx.db.delete(m._id); });

describe("moments and reviews", () => {
  const s = stubs();
  beforeEach(() => s.install());
  afterEach(() => s.restore());

  async function world() {
    const w = await setup();
    await w.t.mutation(api.moments.publish, { ...w.scope, source: "app", device_id: "host-1", root: "/repo", extractors: [EXTRACTOR], judges: [JUDGE] });
    await w.post([{ type: "moment", kind: "conversation", subject: "c_1", at: T0 }]);
    await w.due();
    return w;
  }

  test("a machine whose owner left claims no moment", async () => {
    const w = await world();
    await leave(w.t);
    expect(await w.claim()).toEqual([]);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("moments").first())!.status)).toBe("waiting");
  });

  test("a moment claimed before the leave is not handed back after it", async () => {
    const w = await world();
    const [claimed] = await w.claim();
    expect(claimed).toMatchObject({ source: "app" });
    await leave(w.t);
    await expect(w.complete(claimed!.moment, "c_1")).rejects.toThrow("Unauthorized");
  });

  test("a judgment handed to the machine is not taken after the leave", async () => {
    const w = await world();
    const moment = await w.t.run(async (ctx) => {
      const m = (await ctx.db.query("moments").first())!;
      await ctx.db.patch(m._id, { status: "ready" });
      await ctx.db.patch(w.ids.source, { config: { judge_on: "subscription" } } as any);
      return m.short_id;
    });
    const ask = () => w.t.query(internal.moments.judgedFinishing, { api_token: TOKEN, device_id: "host-1", moment });
    expect((await ask()).moment.short_id).toBe(moment);
    await leave(w.t);
    await expect(ask()).rejects.toThrow("Unauthorized");
  });

  async function reviews() {
    const w = await world();
    const ids = await w.t.run(async (ctx) => {
      const judge = (await ctx.db.query("judges").first())!;
      await ctx.db.patch(judge._id, { agent: { tools: ["Read"], cwd: ".", max_turns: 5, timeout_ms: 60_000 } } as any);
      return { moment_id: (await ctx.db.query("moments").first())!._id, judge_id: judge._id };
    });
    const { review } = await w.t.mutation(internal.agentReviews.enqueue, ids);
    const lease = () => w.t.mutation(internal.agentReviews.lease, { api_token: TOKEN, device_id: "host-1", n: 5 });
    return { ...w, review, lease };
  }

  test("a review is not leased to a machine whose owner left", async () => {
    const w = await reviews();
    await leave(w.t);
    expect(await w.lease()).toEqual([]);
  });

  test("a review running at the leave is stopped there and cannot be handed back", async () => {
    const w = await reviews();
    expect(await w.lease()).toHaveLength(1);
    const renew = () => w.t.mutation(api.agentReviews.renewForCli, { api_token: TOKEN, device_id: "host-1", reviews: [w.review] });
    expect(await renew()).toEqual({ lost: [] });
    await leave(w.t);
    expect(await renew()).toEqual({ lost: [w.review] });
    await expect(w.t.query(internal.agentReviews.handing, { api_token: TOKEN, device_id: "host-1", review: w.review })).rejects.toThrow("Unauthorized");
  });

  test("a review is handed back only by the person whose machine runs it", async () => {
    const w = await reviews();
    await w.lease();
    const other = "o".repeat(64);
    await w.t.run(async (ctx) => {
      const { hashToken } = await import("./apiTokens");
      const user = await ctx.db.insert("users", { name: "Olu" } as any);
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(other), name: "cli", created_at: T0, last_used_at: T0 } as any);
      await ctx.db.insert("team_memberships", { user_id: user, team_id: w.ids.team, role: "member", joined_at: T0 } as any);
    });
    await expect(w.t.query(internal.agentReviews.handing, { api_token: other, device_id: "host-1", review: w.review })).rejects.toThrow("Unauthorized");
  });

  test("the nightly trace asks only the machines of people on the team", async () => {
    const w = await world();
    const profile = (publisher: any) => w.t.run((ctx) => ctx.db.patch(w.ids.project, { line_profile: { finders: [], device_id: "host-1", root: "/repo", publisher_user_id: publisher, changed_at: T0 } } as any));
    await profile(w.ids.user);
    expect(await w.t.mutation(internal.landedChanges.nightly, {})).toEqual({ asked: 1 });
    await leave(w.t);
    expect(await w.t.mutation(internal.landedChanges.nightly, {})).toEqual({ asked: 0 });
    expect(await w.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "line_fixloop").length)).toBe(1);
  });
});

describe("deploys", () => {
  const PROD = { name: "production", command: "./deploy.sh --sha $sha", rollback: "./deploy.sh --rollback --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ci_workflow: "runner:union-ci", machine: "ana-mac" };
  const pub = (ctx: any, token: string, device: string, root: string, target: Record<string, unknown> = PROD) =>
    (publish as any)._handler(ctx, { api_token: token, team_id: TEAM, repository: REPO, targets: [target], device_id: device, root });
  const gone = (t: Record<string, any[]>) => { t.team_memberships = t.team_memberships.filter((m) => m.user_id !== ME); };
  const sends = (t: Record<string, any[]>) => t.daemon_commands.filter((c) => c.command === "line_deploy");

  async function live() {
    const t = await seed();
    for (const m of t.team_memberships) m.role = "admin";
    const ctx = ctxFor(t);
    await pub(ctx, DEPLOY_TOKEN, "ana-mac", "/ana/repo");
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }, { n: 2, files: ["api/b.ts"] }], NOW - 90_000);
    for (const n of [1, 2]) await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(n), repository: REPO, source: "m", at: NOW - 80_000 + n });
    return { t, ctx };
  }

  test("a rollback is not sent to the machine of a publisher who left, and says so", async () => {
    const { t, ctx } = await live();
    gone(t);
    await expect((rollback as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, repository: REPO, reason: "drill" })).rejects.toThrow(/left the team/);
    expect(sends(t)).toEqual([]);
  });

  test("an automatic send names the publisher who left as its reason", async () => {
    const { t, ctx } = await live();
    await pushMain(t, ctx, [{ n: 3, files: ["api/c.ts"] }], NOW - 60_000);
    t.commit_ci.push({ _id: "rn_3", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(3), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW, updated_at: NOW });
    gone(t);
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")?.why).toMatch(/left the team/);
    expect(sends(t)).toEqual([]);
  });

  // Each way a send moves to the next machine: stopped before its command, out of room while preparing, never picked up.
  const MOVES: Array<[string, Record<string, any>, (ctx: any, d: any) => Promise<unknown>]> = [
    ["stopped for want of room", { status: "running" }, (ctx, d) => moveStoppedSend(ctx, d, "Stopped at Send: device busy: 3 sends", NOW)],
    ["out of disk while preparing", { status: "running", entered: "send", send_phase: "preparing" }, (ctx, d) => moveStoppedSend(ctx, d, "Stopped at Send: ENOSPC: no space left on device", NOW)],
    ["not picked up", { status: "requested", created_at: NOW - 60 * 60_000 }, (ctx) => (sweepUnclaimedSends as any)._handler(ctx, {})],
  ];
  for (const [why, fields, move] of MOVES) {
    test(`a send ${why} does not move to another machine of someone who left`, async () => {
      for (const left of [false, true]) {
        const { t, ctx } = await live();
        t.devices.push({ _id: "dev_standby", user_id: ME, device_id: "ana-two", label: "Linux - two", last_seen: Date.now() });
        t.deploy_targets[0].standby = [{ machine: "ana-two", device_id: "ana-two", root: "/two" }];
        t.daemon_commands.push({ _id: "cmd_x", user_id: ME, command: "line_deploy", args: "{}", target_device_id: "ana-mac", created_at: NOW - 60 * 60_000 });
        t.deploys.push({ _id: "dp_x", short_id: "dp-90", workspace: WS, team_id: TEAM, target: "production", repository: REPO, device_id: "ana-mac", send_command: "cmd_x", started_by: { kind: "person", name: "Ana", user_id: ME }, carries: [], event_ids: [], created_at: NOW, updated_at: NOW, ...fields });
        if (left) gone(t);
        await move(ctx, t.deploys.at(-1));
        expect(t.deploys.at(-1)!.device_id).toBe(left ? "ana-mac" : "ana-two");
      }
    });
  }

  test("a member's publish takes a pinned target off the machine of a publisher who left", async () => {
    const { t, ctx } = await live();
    gone(t);
    await pub(ctx, BO_TOKEN, "bo-box", "/bo/repo");
    expect(t.deploy_targets[0]).toMatchObject({ machine: "ana-mac", publisher_user_id: BO });
    expect(t.deploy_targets[0].device_id).toBeUndefined();
  });
});
