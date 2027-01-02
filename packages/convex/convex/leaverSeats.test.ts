// The team's roles, its line, its flow runs and its sessions, after the person whose machine or grant they use has left
// the team. Synthetic data only.
import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { HOST, NOW, fixtures, takeNow } from "./orgLine.testkit";
import { lineQueueFor, startPlanned, sweepCore } from "./orgLine";
import { lineSlugOf } from "./orgRoles";
import { userCanAccessRole, userCanAdminRole } from "./lib/orgAccess";
import { reachableRole } from "./pendingMessages";
import { deliverToAnchor } from "./anchors";
import { queueRunOnDaemon } from "./workflow_runs";

beforeEach(takeNow);

setDefaultTimeout(60_000);

const ANA = "a".repeat(64);

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const ana = await db.insert("users", { name: "Ana" });
    const ben = await db.insert("users", { name: "Ben" });
    const team = await db.insert("teams", { name: "Acme", created_at: now, invite_code: "CODE", features: { org: true, line: true } });
    const bot = await db.insert("users", { name: "Acme agent", is_bot: true, team_id: team });
    for (const [user_id, role] of [[ana, "member"], [ben, "admin"]]) await db.insert("team_memberships", { user_id, team_id: team, role, joined_at: now });
    await db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(ANA), name: "cli", created_at: now, last_used_at: now });
    const standing = await db.insert("conversations", { user_id: ana, team_id: team, agent_type: "claude_code", session_id: "standing", title: "Growth", started_at: 1, updated_at: 1, message_count: 0, is_private: false, status: "active" });
    const anchor = await db.insert("anchors", { bot_user_id: bot, host_user_id: ana, scope_type: "team", team_id: team, name: "Growth", conversation_id: standing, status: "active", created_at: now, updated_at: now });
    const role = await db.insert("org_roles", { short_id: "or-1", name: "Growth", handle: "growth", host_user_id: ana, scope_type: "team", team_id: team, anchor_id: anchor, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: now, updated_at: now, reports_to: { kind: "user", user_id: ben } });
    await db.patch(standing, { standing_role_id: role });
    const task = await db.insert("tasks", { user_id: ben, team_id: team, workspace: `team:${team}`, short_id: "ct-1", title: "Fix", status: "in_progress", task_type: "task", priority: "medium", source: "human", created_at: now, updated_at: now });
    const run = await db.insert("workflow_runs", { user_id: ana, status: "running", current_node_id: "build", node_statuses: [{ node_id: "build", status: "running" }], runner_device: "ana-mac", task_id: task, created_at: now, updated_at: now, workspace: `team:${team}`, team_id: team });
    await db.patch(task, { workflow_run_id: run });
    return { ana, ben, bot, team, standing, anchor, role, task, run };
  });
  const leaves = () => t.run(async (ctx) => {
    for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === ids.ana) await ctx.db.delete(m._id);
  });
  return { t, ...ids, leaves, row: (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any> };
}

describe("a role whose host left the team", () => {
  test("the host sees and changes the role only while on the team", async () => {
    const w = await world();
    const may = () => w.t.run(async (ctx) => { const role = (await ctx.db.get(w.role)) as any; return [await userCanAccessRole(ctx, w.ana, role), await userCanAdminRole(ctx, w.ana, role)]; });
    expect(await may()).toEqual([true, true]);
    await w.leaves();
    expect(await may()).toEqual([false, false]);
  });

  test("the team's words no longer reach the standing session on their machine", async () => {
    const w = await world();
    expect(await w.t.run(async (ctx) => !!(await reachableRole(ctx, w.role)))).toBe(true);
    await w.leaves();
    expect(await w.t.run(async (ctx) => !!(await reachableRole(ctx, w.role)))).toBe(false);
    await expect(w.t.run((ctx) => deliverToAnchor(ctx, w.anchor, "the plan"))).rejects.toThrow("no longer on the team");
    const wake = w.t.withIdentity({ subject: `${w.ben}|s` } as any).mutation(api.orgRoles.wake, { role_id: String(w.role), message: "the plan" } as any);
    await expect(wake).rejects.toThrow("no longer on the team");
    expect(await w.t.run((ctx) => ctx.db.query("pending_messages").collect())).toEqual([]);
  });

  test("its line starts nothing on their machine, and starts again once they are back", async () => {
    const { ctx, tables } = fixtures();
    const seats = tables.team_memberships;
    tables.team_memberships = seats.filter((m: any) => m.user_id !== HOST);
    expect((await sweepCore(ctx, NOW)).started).toEqual([]);
    expect(await startPlanned(ctx, { role_id: tables.org_roles[0]._id, task_id: "tasks_1" }, NOW)).toBeNull();
    expect(tables.daemon_commands).toHaveLength(0);
    tables.team_memberships = seats;
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(1);
  });
});

describe("a role whose runner has two flows of its line's name", () => {
  test("its line waits and says why without failing the sweep, and starts once one is renamed", async () => {
    const { ctx, tables } = fixtures();
    const role = tables.org_roles[0];
    const slug = lineSlugOf(role);
    const flow = (_id: string, workspace: string) => ({ _id, _creationTime: 1, user_id: HOST, slug, name: slug, workspace, nodes: [], edges: [], created_at: 1, updated_at: 1 });
    tables.workflows = [flow("workflows_team", `team:${role.team_id}`), flow("workflows_own", `user:${HOST}`)];
    expect((await sweepCore(ctx, NOW)).started).toEqual([]);
    expect(await startPlanned(ctx, { role_id: role._id, task_id: "tasks_1" }, NOW)).toBeNull();
    expect((await lineQueueFor(ctx, role, NOW)).waiting).toContain("more than one flow named");
    tables.workflows[1].slug = "another";
    expect((await sweepCore(ctx, NOW)).started).toHaveLength(1);
  });
});

describe("a team's flow run on the machine of someone who left", () => {
  const report = (w: any) => w.t.mutation(api.workflow_runs.updateProgress, { api_token: ANA, run_id: w.run, current_node_id: "done", node_id: "build", node_status: "completed", run_status: "completed" });

  test("their machine's report ends the run and leaves the task where it was", async () => {
    const w = await world();
    await w.leaves();
    expect(await report(w)).toMatchObject({ ended: { status: "failed" } });
    expect((await w.row(w.run)).status).toBe("failed");
    expect((await w.row(w.task)).status).toBe("in_progress");
  });

  test("it is not handed back to their machine, and a member's run and the team's agent account's are", async () => {
    const w = await world();
    const queue = (user: any) => w.t.run(async (ctx) => { await ctx.db.patch(w.run, { user_id: user }); await queueRunOnDaemon(ctx as any, user, w.run, { device: "d" }); });
    await queue(w.ana);
    await queue(w.bot);
    await w.leaves();
    await expect(queue(w.ana)).rejects.toThrow("left the team");
    await w.t.run((ctx) => ctx.db.patch(w.run, { user_id: w.ana }));
    expect(await w.t.mutation(api.workflow_runs.getForDaemon, { api_token: ANA, run_id: w.run })).toMatchObject({ error: expect.stringContaining("left the team") });
  });
});
