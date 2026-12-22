// Outbound issue sync follows the task's workspace: a new task goes to the
// provider only when it is filed in the source's own workspace. Tasks are
// filed through the real mutations, so each route to a push is a real one.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

const TOKEN = "issue-new-task-test-token";
const NOW = Date.now();

async function world(scope: "team" | "personal" = "team") {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "t", created_at: NOW, last_used_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" } as any);
    const filed = scope === "team" ? { team_id: team, workspace: `team:${team}` } : { workspace: `user:${user}` };
    const project = await ctx.db.insert("projects", { user_id: user, ...filed, short_id: "pj-1", title: "Widgets", status: "active", created_at: NOW, updated_at: NOW } as any);
    await ctx.db.insert("issue_sync_sources", {
      provider: "linear", kind: "linear_team", external_id: "team_abc", name: "Widgets", project_id: project, user_id: user, ...filed,
      status: "active", auto_spawn: false, push_new_tasks: true, created_at: NOW, updated_at: NOW,
    } as any);
    const session = await ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: "sess-1", started_at: NOW, updated_at: NOW,
      message_count: 3, is_private: false, team_visibility: "full", status: "active",
    } as any);
    return { team, user, project, session };
  });
  const create = (args: Record<string, unknown>) =>
    t.mutation(api.tasks.create, { api_token: TOKEN, title: "Ship it", description: "Words", ...args } as any) as Promise<{ id: Id<"tasks">; short_id: string }>;
  const row = (id: Id<"tasks">) => t.run((ctx) => ctx.db.get(id));
  /** Whether filing scheduled a push of this task, and what that push reads. */
  const push = async (id: Id<"tasks">) => ({
    scheduled: (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .some((s) => s.name.includes("pushNewTask") && (s.args[0] as any).task_id === id),
    reads: (await t.query(internal.issueSync.newTaskPushContext, { task_id: id })) as any,
  });
  return { t, ids, create, row, push };
}

describe("a new task in a synced project", () => {
  test("filed under a task whose session was made private is not sent to the team's provider", async () => {
    const { t, ids, create, row, push } = await world();
    const parent = await create({ workspace: "team", team_id: ids.team, project_id: ids.project, conversation_id: "sess-1" });
    await t.mutation(api.conversations.setPrivacyBySessionId, { session_id: "sess-1", is_private: true, api_token: TOKEN } as any);
    expect(await row(parent.id)).toMatchObject({ workspace: `user:${ids.user}`, project_id: ids.project });

    const child = await create({ parent_id: parent.short_id, conversation_id: "sess-1" });
    expect(await row(child.id)).toMatchObject({ workspace: `user:${ids.user}`, project_id: ids.project });
    expect(await push(child.id)).toEqual({ scheduled: true, reads: null });
  });

  test("a personal task routed to the team and kept is not sent to the team's provider", async () => {
    const { t, ids, create, row, push } = await world();
    const task = await create({ workspace: "personal", ephemeral: true });
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: task.short_id, team_id: ids.team, project_id: ids.project, ephemeral: false } as any);
    expect(await row(task.id)).toMatchObject({ workspace: `user:${ids.user}`, team_id: ids.team, project_id: ids.project });
    expect(await push(task.id)).toEqual({ scheduled: true, reads: null });
  });

  test("filed in the team is sent to the team's provider", async () => {
    const { ids, create, push } = await world();
    const task = await create({ workspace: "team", team_id: ids.team, project_id: ids.project });
    expect(await push(task.id)).toMatchObject({ scheduled: true, reads: { title: "Ship it", description: "Words", team_id: ids.team } });
  });

  test("filed by a personal source's owner is sent to that source's provider", async () => {
    const { ids, create, push } = await world("personal");
    const task = await create({ workspace: "personal", project_id: ids.project });
    expect(await push(task.id)).toMatchObject({ scheduled: true, reads: { title: "Ship it", description: "Words", user_id: ids.user } });
  });

  test("with a missing or unknown workspace is not sent", async () => {
    const { t, ids, create, push } = await world();
    const task = await create({ workspace: "team", team_id: ids.team, project_id: ids.project });
    for (const workspace of [undefined, "restricted:x"]) {
      await t.run((ctx) => ctx.db.patch(task.id, { workspace }));
      expect((await push(task.id)).reads).toBeNull();
    }
  });
});
