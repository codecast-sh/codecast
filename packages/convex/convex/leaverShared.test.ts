// What a person who left a team still holds of it: a flow they published, a view they shared, a checkout they publish,
// the things they watched, and the invite link. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { emitNotification } from "./notificationRouter";
import { localSourcesFor } from "./repos";
import { flowSourceTexts } from "./leaverShared.testkit";

setDefaultTimeout(60_000);

const ANA = "a".repeat(64);
const NOW = Date.now();

async function world(email?: string) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const person = async (name: string, mail?: string) => db.insert("users", { name, ...(mail ? { email: mail } : {}) });
    const ana = await person("Ana", email);
    const ben = await person("Ben", "ben@example.com");
    const cy = await person("Cy", "cy@example.com");
    const team = await db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "CODE", invite_code_expires_at: NOW + 6 * 86_400_000 });
    const other = await db.insert("teams", { name: "Other", created_at: NOW, invite_code: "y" });
    for (const [user_id, team_id, role] of [[ana, team, "member"], [ben, team, "admin"], [cy, other, "admin"]] as const) {
      await db.insert("team_memberships", { user_id, team_id, role, joined_at: NOW });
    }
    await db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(ANA), name: "cli", created_at: NOW, last_used_at: NOW });
    return { ana, ben, cy, team, other };
  });
  const as = (user: string) => t.withIdentity({ subject: `${user}|test` } as any);
  const leaves = () => t.run(async (ctx) => {
    for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === ids.ana) await ctx.db.delete(m._id);
  });
  return { t, ...ids, as, leaves };
}

describe("a flow published to a team its author left", () => {
  const push = (w: any, goal: string) => w.t.mutation(api.workflows.upsert, { api_token: ANA, ...flowSourceTexts("ship-it", goal) });
  const published = (w: any) => w.t.run((ctx: any) => ctx.db.insert("workflows", { user_id: w.ana, team_id: w.team, workspace: `team:${w.team}`, ...flowSourceTexts("ship-it", "first"), created_at: NOW, updated_at: NOW }));

  test("their push makes a flow of their own and leaves the team's as it stood", async () => {
    const w = await world();
    const id = await published(w);
    await push(w, "second");
    expect((await w.t.run((ctx) => ctx.db.get(id)) as any).goal).toBe("second");
    await w.leaves();
    await push(w, "third");
    await push(w, "fourth");
    const rows: any[] = await w.t.run((ctx) => ctx.db.query("workflows").collect());
    expect(rows.map((r) => [r.workspace, r.goal])).toEqual([[`team:${w.team}`, "second"], [`user:${w.ana}`, "fourth"]]);
    expect(await w.as(w.ana).query(api.workflows.webGetBySlug, { slug: "ship-it" })).toMatchObject({ goal: "fourth" });
  });

  test("rejoining never lets an ambiguous push or removal choose between copies", async () => {
    const w = await world();
    await published(w);
    await w.leaves();
    await push(w, "personal");
    await w.t.run((ctx) => ctx.db.insert("team_memberships", { user_id: w.ana, team_id: w.team, role: "member", joined_at: NOW }));
    await expect(push(w, "replacement")).rejects.toThrow("More than one flow");
    await expect(w.as(w.ana).mutation(api.workflows.webRemove, { slug: "ship-it" })).rejects.toThrow("More than one flow");
    const rows = await w.t.run((ctx) => ctx.db.query("workflows").collect());
    expect(rows.map((r) => r.goal)).toEqual(["first", "personal"]);
  });

  test("history and location require membership or a readable run", async () => {
    const w = await world();
    const workflow_id = await published(w);
    const origin = { device_id: "dev", root: "/repo", file: "team.cast", files: [], graph_hash: "g", nodes: [] };
    await w.t.mutation(api.workflows.upsert, { api_token: ANA, ...flowSourceTexts("ship-it", "team"), origin });
    const viewer = w.as(w.ana);
    const versions = () => viewer.query(api.lineActions.versions, { workflow_id });
    const edit = () => viewer.query(api.lineActions.editability, { workflow_id });
    expect(await versions()).toHaveLength(1);
    expect(await edit()).toMatchObject({ home: { file: "team.cast" } });
    await w.leaves();
    expect(await versions()).toEqual([]);
    expect(await edit()).toMatchObject({ editable: false, home: null });
    await w.t.mutation(api.workflows.upsert, { api_token: ANA, ...flowSourceTexts("ship-it", "personal"), origin: { ...origin, file: "personal.cast" } });
    expect(JSON.stringify(await edit())).not.toContain("team.cast");
    await w.t.run((ctx) => ctx.db.insert("workflow_runs", {
      workflow_id, user_id: w.ana, workspace: `user:${w.ana}`, status: "completed", node_statuses: [], created_at: NOW, updated_at: NOW,
    }));
    expect(await versions()).toHaveLength(1);
    expect(await edit()).toMatchObject({ editable: false, home: { file: "team.cast" } });
  });

  test("CLI routing checks the task, the live flow and the runner's fallback", async () => {
    const w = await world();
    const workflow_id = await published(w);
    const route = (task: string) => w.t.query(api.workflows.lineVersionForCli, { api_token: ANA, task });
    await w.t.run(async (ctx) => {
      const workspace = `team:${w.team}`;
      await ctx.db.patch(workflow_id, { serves: ["review"] });
      await ctx.db.insert("live_flows", { workspace, team_id: w.team, workflow_id, on: true, changed_by: w.ana, changed_at: NOW, created_at: NOW });
      const task = (short_id: string, user_id: typeof w.ana, workspace: string) => ctx.db.insert("tasks", {
        short_id, user_id, workspace, title: "Review", source: "signal", status: "open", created_at: NOW, updated_at: NOW,
      });
      await task("ct-1", w.ben, workspace);
      await task("ct-2", w.ana, workspace);
      for (const [short_id, user_id] of [["ct-3", w.ana], ["ct-4", w.ben]] as const) {
        const workspace = `user:${user_id}`;
        const task_id = await task(short_id, user_id, workspace);
        await ctx.db.insert("signals", { task_id, user_id, workspace, short_id: `sg-${short_id}`, source: "review",
          kind: "bug", fingerprint: short_id, title: "Review", observed_at: NOW, created_at: NOW, attach: "new" });
      }
    });
    expect(await route("ct-4")).toEqual({ version: null }); // Another person’s task, even with an accessible fallback.
    for (const task of ["ct-1", "ct-2", "ct-3"]) expect(await route(task)).toMatchObject({ version: { slug: "ship-it" } });
    await w.leaves();
    for (const task of ["ct-1", "ct-2", "ct-3"]) expect(await route(task)).toEqual({ version: null });
  });

  test("they can neither read it by slug nor delete it", async () => {
    const w = await world();
    const id = await published(w);
    const viewer = w.as(w.ana);
    const cli = () => w.t.mutation(api.workflows.list, { api_token: ANA });
    expect(await viewer.query(api.workflows.webGet, { id })).toMatchObject({ goal: "first" });
    expect(await viewer.query(api.workflows.webList, {})).toHaveLength(1);
    expect((await cli()).workflows).toHaveLength(1);
    await w.leaves();
    expect(await viewer.query(api.workflows.webGet, { id })).toBeNull();
    expect(await viewer.query(api.workflows.webList, {})).toEqual([]);
    expect(await cli()).toEqual({ workflows: [] });
    expect(await w.as(w.ana).query(api.workflows.webGetBySlug, { slug: "ship-it" })).toBeNull();
    expect(await w.as(w.ana).mutation(api.workflows.webRemove, { slug: "ship-it" })).toEqual({ removed: false });
    expect(await w.t.run((ctx) => ctx.db.get(id))).not.toBeNull();
  });
});

describe("a shared view", () => {
  const view = (w: any) => w.t.run((ctx: any) => ctx.db.insert("saved_views", { user_id: w.ana, team_id: w.team, shared: true, name: "Mine", page: "tasks", prefs: {}, created_at: NOW, updated_at: NOW }));
  test("stops being shared when its owner, gone from the team, edits it", async () => {
    const w = await world();
    const id = await view(w);
    await w.as(w.ana).mutation(api.savedViews.webUpdate, { id, name: "Still on" });
    expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({ name: "Still on", shared: true });
    await w.leaves();
    await w.as(w.ana).mutation(api.savedViews.webUpdate, { id, name: "Gone" });
    expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({ shared: false });
  });
  test("cannot be moved, still shared, into a team its owner is not on", async () => {
    const w = await world();
    const id = await view(w);
    await w.as(w.ana).mutation(api.savedViews.webUpdate, { id, team_id: w.other });
    expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({ shared: false });
  });
});

test("a checkout answers its team's reads only while its owner is on the team", async () => {
  const w = await world();
  const request_id = await w.t.run(async (ctx) => {
    const db = ctx.db as any;
    await db.insert("repo_sources", { user_id: w.ana, team_id: w.team, repository: "acme/app", root: "/r", enabled: true, last_synced_at: NOW, created_at: NOW, updated_at: NOW });
    return await db.insert("repo_read_requests", { team_id: w.team, repository: "acme/app", kind: "blob", ref: "main", path: "a.ts", status: "pending", created_at: NOW, updated_at: NOW, key: "k", requested_at: NOW, requested_by: w.ben });
  });
  const seen = async () => [(await w.t.query(api.repos.pendingLocalReads, { api_token: ANA })).length, (await w.t.run((ctx) => localSourcesFor(ctx, "acme/app"))).length];
  expect(await seen()).toEqual([1, 1]);
  await w.leaves();
  expect(await seen()).toEqual([0, 0]);
  await expect(w.t.mutation(api.repos.answerLocalRead, { api_token: ANA, request_id, error: "no" })).rejects.toThrow("Forbidden");
});

test("someone watching a team's task, plan or session hears nothing once they left", async () => {
  const w = await world();
  const ids = await w.t.run(async (ctx) => {
    const db = ctx.db as any;
    const at = { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ben, created_at: NOW, updated_at: NOW };
    const task = await db.insert("tasks", { ...at, short_id: "ct-1", title: "T", status: "open", priority: "medium", task_type: "task", source: "human", attempt_count: 0, retry_count: 0, max_retries: 3 });
    const plan = await db.insert("plans", { ...at, short_id: "pl-1", title: "P", status: "active", source: "human" });
    const conversation = await db.insert("conversations", { user_id: w.ben, team_id: w.team, agent_type: "claude_code", session_id: "s1", title: "S", started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active" });
    for (const [entity_type, entity_id] of [["task", task], ["plan", plan], ["conversation", conversation]]) {
      await db.insert("entity_subscriptions", { user_id: w.ana, entity_type, entity_id, reason: "watching", muted: false, created_at: NOW });
    }
    return { task, plan, conversation };
  });
  const heard = async () => {
    for (const [type, id] of Object.entries(ids)) {
      await w.t.run((ctx) => emitNotification(ctx as any, { event_type: type === "plan" ? "plan_status_changed" : type === "task" ? "task_commented" : "conversation_comment", actor_user_id: w.ben, entity_type: type, entity_id: id, message: "hello" } as any));
    }
    const rows: any[] = await w.t.run((ctx) => ctx.db.query("notifications").collect());
    return rows.filter((n) => n.recipient_user_id === w.ana).length;
  };
  expect(await heard()).toBe(3);
  await w.leaves();
  expect(await heard()).toBe(3);
});

describe("the invite link a removed person still holds", () => {
  for (const [name, change] of [["with no email", undefined], ["who changed their email", "new@example.com"]] as const) {
    test(`does not admit someone ${name}`, async () => {
      const w = await world(change ? "ana@example.com" : undefined);
      await w.as(w.ben).mutation(api.teams.removeMember, { member_user_id: w.ana, team_id: w.team });
      if (change) await w.t.run((ctx) => ctx.db.patch(w.ana, { email: change }));
      await expect(w.as(w.ana).mutation(api.teams.joinTeam, { invite_code: "CODE" })).rejects.toThrow("Invite code expired");
      await w.as(w.cy).mutation(api.teams.joinTeam, { invite_code: "CODE" });
    });
  }
  test("does not admit someone removed through the older call", async () => {
    const w = await world("ana@example.com");
    await w.as(w.ben).mutation(api.teams.removeFromTeam, { user_id: w.ana, team_id: w.team });
    await expect(w.as(w.ana).mutation(api.teams.joinTeam, { invite_code: "CODE" })).rejects.toThrow("Invite code expired");
  });
  test("admits someone who left by themselves", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === w.ana) await ctx.db.patch(m._id, { role: "admin" }); });
    await w.as(w.ana).mutation(api.teams.removeMember, { member_user_id: w.ana, team_id: w.team });
    await w.as(w.ana).mutation(api.teams.joinTeam, { invite_code: "CODE" });
  });
});
