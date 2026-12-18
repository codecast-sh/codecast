// A task or plan created from a session that names no project files under the
// session's project (lib/sessionProject): the session's own project first,
// then the project of the plan or task it is bound to. An explicit project
// wins, and a project from another workspace is never inherited.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);
const api = anyApi as any;
const TOKEN = "e".repeat(64);
const T0 = 1_790_000_000_000;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: T0 } as any);
    await ctx.db.insert("team_memberships", { team_id: team, user_id: me, role: "admin", joined_at: T0 } as any);
    const teamProject = await ctx.db.insert("projects", {
      user_id: me, team_id: team, workspace: `team:${team}`, title: "Team work", status: "active", created_at: T0, updated_at: T0,
    } as any);
    return { me, team, teamProject };
  });
  const mine = (await t.mutation(api.projects.create, { api_token: TOKEN, title: "Mine" })).id;
  const other = (await t.mutation(api.projects.create, { api_token: TOKEN, title: "Other" })).id;
  const session = (sessionId: string, fields: Record<string, any>) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: ids.me, is_private: true, agent_type: "claude_code", session_id: sessionId,
    started_at: T0, updated_at: T0, message_count: 1, status: "active", ...fields,
  } as any));
  const projectOf = (id: string) => t.run(async (ctx) => (await ctx.db.get(id as any) as any)?.project_id ?? null);
  return { t, ...ids, mine, other, session, projectOf };
}

test("a task and a plan created from a session with a project land in it", async () => {
  const { t, mine, session, projectOf } = await setup();
  await session("s-proj", { project_id: mine });
  const task = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "From session", conversation_id: "s-proj" });
  expect(await projectOf(task.id)).toBe(mine);
  const plan = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Plan from session", conversation_id: "s-proj" });
  expect(await projectOf(plan.id)).toBe(mine);
});

test("an explicit project wins over the session's", async () => {
  const { t, mine, other, session, projectOf } = await setup();
  await session("s-proj", { project_id: mine });
  const task = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Explicit", conversation_id: "s-proj", project_id: other });
  expect(await projectOf(task.id)).toBe(other);
  const plan = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Explicit plan", conversation_id: "s-proj", project_id: other });
  expect(await projectOf(plan.id)).toBe(other);
});

test("a task under a plan keeps the plan's container, not the session's project", async () => {
  const { t, mine, other, session, projectOf } = await setup();
  const plan = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Filed", project_id: other });
  await session("s-proj", { project_id: mine });
  const task = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Under plan", conversation_id: "s-proj", plan_id: plan.short_id });
  expect(await projectOf(task.id)).toBe(other);
});

test("a session with no project falls back to its bound plan's, then its bound task's", async () => {
  const { t, mine, other, session, projectOf } = await setup();
  const boundPlan = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Bound", project_id: mine });
  await session("s-plan", { active_plan_id: boundPlan.id });
  const viaPlan = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Via plan", conversation_id: "s-plan" });
  // The bound plan only lends its project: the task is not put on the plan.
  expect(await projectOf(viaPlan.id)).toBe(mine);
  expect(await t.run(async (ctx) => (await ctx.db.get(viaPlan.id as any) as any)?.plan_id ?? null)).toBeNull();

  const boundTask = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Bound task", project_id: other });
  await session("s-task", { active_task_id: boundTask.id });
  const viaTask = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Via task", conversation_id: "s-task" });
  expect(await projectOf(viaTask.id)).toBe(other);
});

test("a project from another workspace is never inherited", async () => {
  const { t, teamProject, session, projectOf } = await setup();
  // A private session (personal workspace) whose project is a team project.
  await session("s-cross", { project_id: teamProject });
  const task = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Personal", conversation_id: "s-cross" });
  expect(await projectOf(task.id)).toBeNull();
  const plan = await t.mutation(api.plans.create, { api_token: TOKEN, title: "Personal plan", conversation_id: "s-cross" });
  expect(await projectOf(plan.id)).toBeNull();
});

test("a team-visible session's team project is inherited by its team-workspace task", async () => {
  const { t, team, teamProject, session, projectOf } = await setup();
  await session("s-team", { project_id: teamProject, is_private: false, team_id: team });
  const task = await t.mutation(api.tasks.create, { api_token: TOKEN, title: "Team", conversation_id: "s-team" });
  expect(await projectOf(task.id)).toBe(teamProject);
});
