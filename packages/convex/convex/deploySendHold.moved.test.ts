// A send holds only its own target, on the machine it is on, and a deploy closed by hand ends its run (Dec 15).
// dp-5774's run sat in Send on Ashot's Main Mac, which could not make a worktree; production and line-flows moved to
// intern-box-m4pro, and the deploy was closed as failed by hand, yet every auto-deploy pass said "dp-5774 is still
// sending on production's machine" until the run was cancelled 25 minutes later. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { targetSending } from "./deploySendHold";
import { closeSuperseded } from "./lib/deployRows";

setDefaultTimeout(120_000);

const TOKEN = "send-hold-moved-token";
const OLD = "76e7d3d6-main-mac";
const NEW = "0c621d6e-intern-box";
const REPO = "acme/app";

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 } as any);
    const workspace = `team:${team}`;
    for (const name of ["production", "line-flows"]) {
      await ctx.db.insert("deploy_targets", { workspace, team_id: team, repository: REPO, name, runs: "here", policy: "auto", paths: ["**"], command: "./deploy.sh --sha $sha", device_id: NEW, root: "/repo", publisher_user_id: user, published_at: now, updated_at: now } as any);
    }
    return { user, team, workspace };
  });
  let n = 5700;
  /** A codecast deploy of `target`; with `runner`, its line-deploy run is in Send on that machine. */
  const deploy = (o: { target?: string; runner?: string; asked?: string; status?: "requested" | "running" } = {}) => t.run(async (ctx) => {
    const now = Date.now();
    const run = o.runner ? await ctx.db.insert("workflow_runs", {
      user_id: ids.user, status: "running", current_node_id: "send", runner_device: o.runner, started_at: now, updated_at: now,
      node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "running", started_at: now }, { node_id: "returned", status: "pending" }],
    } as any) : undefined;
    const short = `dp-${++n}`;
    await ctx.db.insert("deploys", {
      short_id: short, workspace: ids.workspace, team_id: ids.team, target: o.target ?? "production", repository: REPO, status: o.status ?? (run ? "running" : "requested"),
      trigger: "schedule", source: "codecast", event_ids: [], carries: [], action: "deploy", created_at: now, updated_at: now,
      ...(run ? { run_id: run } : {}), ...(o.asked ? { device_id: o.asked } : {}),
    } as any);
    if (run) await ctx.db.patch(run, { goal_override: short } as any);
    return { short, run };
  });
  const held = (target = "production") => t.run(async (ctx) => {
    const row = (await ctx.db.query("deploy_targets").collect()).find((r: any) => r.name === target)!;
    return (await targetSending(ctx, row as any))?.short_id ?? null;
  });
  const clear = () => t.run(async (ctx) => { for (const d of await ctx.db.query("deploys").collect()) await ctx.db.delete(d._id); });
  return { t, ...ids, deploy, held, clear };
}

describe("a send holds only its own target, on the machine it is on", () => {
  test("a target moved to a new machine is not held by its old deploy still in Send on the old one, but is by a Send on the new one", async () => {
    const s = await setup();
    await s.deploy({ runner: OLD });
    expect(await s.held()).toBeNull();
    expect(await s.held("line-flows")).toBeNull();
    // Asked of the old machine and never picked up: not held either.
    await s.deploy({ asked: OLD });
    expect(await s.held()).toBeNull();
    const onNew = await s.deploy({ runner: NEW });
    expect(await s.held()).toBe(onNew.short);
    // Another target on the new machine is not held by it: one send at a time per target.
    expect(await s.held("line-flows")).toBeNull();
    // Asked of the new machine and not yet started holds it.
    await s.clear();
    const asked = await s.deploy({ asked: NEW });
    expect(await s.held()).toBe(asked.short);
    expect(await s.held("line-flows")).toBeNull();
    // A row from before either machine was recorded still holds, as before.
    await s.clear();
    const legacy = await s.deploy();
    expect(await s.held()).toBe(legacy.short);
  });

  test("a deploy reported failed while its run is still in Send ends the run with a reason, and frees the machine", async () => {
    const s = await setup();
    const stuck = await s.deploy({ runner: NEW });
    expect(await s.held()).toBe(stuck.short);
    await s.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: stuck.short, status: "failed", note: "Main Mac could not make a worktree; ended so the next auto-send can go" });
    const run: any = await s.t.run((ctx) => ctx.db.get(stuck.run!));
    expect(run.status).toBe("failed");
    expect(run.fail_reason).toBe(`${stuck.short} was closed as failed: Main Mac could not make a worktree; ended so the next auto-send can go`);
    expect(await s.held()).toBeNull();
    // Cancelled the same way.
    const other = await s.deploy({ runner: NEW });
    await s.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: other.short, status: "cancelled" });
    expect(((await s.t.run((ctx) => ctx.db.get(other.run!))) as any).status).toBe("failed");
  });

  test("a run reporting its own failure from Returned is left to finish", async () => {
    const s = await setup();
    const own = await s.deploy({ runner: NEW });
    await s.t.run(async (ctx) => ctx.db.patch(own.run!, { current_node_id: "returned", node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "failed" }, { node_id: "returned", status: "running" }] } as any));
    await s.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: own.short, status: "failed", note: "Stopped at Send: exited 1" });
    expect(((await s.t.run((ctx) => ctx.db.get(own.run!))) as any).status).toBe("running");
  });

  test("a deploy superseded while its Send runs on the same machine still holds it", async () => {
    const s = await setup();
    const sending = await s.deploy({ runner: NEW });
    await s.t.run(async (ctx) => {
      const now = Date.now();
      const live = await ctx.db.insert("deploys", { short_id: "dp-9999", workspace: s.workspace, team_id: s.team, target: "production", repository: REPO, status: "live", trigger: "outside", source: "github: Deploy", event_ids: [], carries: [], created_at: now + 1, updated_at: now + 1, live_at: now + 1 } as any);
      await closeSuperseded(ctx, (await ctx.db.get(live))!);
    });
    const row: any = await s.t.run(async (ctx) => (await ctx.db.query("deploys").collect()).find((d: any) => d.short_id === sending.short));
    expect(row).toMatchObject({ status: "cancelled", superseded_by: "dp-9999" });
    expect(((await s.t.run((ctx) => ctx.db.get(sending.run!))) as any).status).toBe("running");
    expect(await s.held()).toBe(sending.short);
  });
});
