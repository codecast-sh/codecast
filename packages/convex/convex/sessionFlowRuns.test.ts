import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

const NOW = 1_800_000_000_000;

test("a team's feed carries the newest change run of every session it speaks for, each once", async () => {
  const t = convexTest(schema, allModules);
  const w = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW } as any);
    const conv = () => ctx.db.insert("conversations", { user_id: user, team_id: team, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any);
    const [lead, a, b] = [await conv(), await conv(), await conv()];
    const workflow = await ctx.db.insert("workflows", { user_id: user, name: "change", slug: "change", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any);
    const run = (at: number, over: Record<string, unknown>) => ctx.db.insert("workflow_runs", {
      user_id: user, workspace: `team:${team}`, workflow_id: workflow, workflow_name: "change", status: "running", node_statuses: [], run_kind: "routine", created_at: at, updated_at: at, ...over,
    } as any);
    const old = await run(NOW, { spawner_conversation_id: lead, subject_conversation_id: a });
    const forA = await run(NOW + 1, { spawner_conversation_id: lead, subject_conversation_id: a });
    const forB = await run(NOW + 2, { spawner_conversation_id: lead, subject_conversation_id: b });
    return { user, team, old, forA, forB };
  });
  const got = await t.withIdentity({ subject: `${w.user}|session` }).query(api.sessionFlowRuns.forTeam, { team_id: w.team });
  expect(got.map((r: any) => r._id)).toEqual([w.forB, w.forA]);
});

test("it carries each change's newest run too, one no session started and a second change of one session included", async () => {
  const t = convexTest(schema, allModules);
  const w = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW } as any);
    const session = await ctx.db.insert("conversations", { user_id: user, team_id: team, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any);
    const workflow = await ctx.db.insert("workflows", { user_id: user, name: "change", slug: "change", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any);
    const change = (n: number) => ctx.db.insert("code_changes", { short_id: `chg-${n}`, title: "One", repository: "o/r", workspace: `team:${team}`, team_id: team, user_id: user, created_at: NOW, updated_at: NOW } as any);
    const run = (at: number, over: Record<string, unknown>) => ctx.db.insert("workflow_runs", {
      user_id: user, workspace: `team:${team}`, workflow_id: workflow, workflow_name: "change", status: "running", node_statuses: [], run_kind: "routine", created_at: NOW + at, updated_at: NOW + at, ...over,
    } as any);
    const [one, two, three] = [await change(1), await change(2), await change(3)];
    const second = await run(1, { spawner_conversation_id: session, change_id: two });
    const first = await run(2, { spawner_conversation_id: session, change_id: one });
    await run(3, { change_id: three });
    const nobody = await run(4, { change_id: three });
    return { user, team, ids: [nobody, first, second] };
  });
  const got = await t.withIdentity({ subject: `${w.user}|session` }).query(api.sessionFlowRuns.forTeam, { team_id: w.team });
  expect(got.map((r: any) => r._id)).toEqual(w.ids);
});
