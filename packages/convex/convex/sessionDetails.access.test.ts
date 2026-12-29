import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { makeSessionStartsDb } from "./lib/sessionStarts";

// Lists that name sessions in passing (a profile, the Prompts page, message
// threads, the bell) show each reader no more than the session itself does.

const DAY = "2026-12-29";
const NOON = Date.parse(`${DAY}T12:00:00Z`);

async function world(conv: Record<string, unknown>) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const db = makeSessionStartsDb(ctx.db, ctx.db);
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name}@example.test` } as any);
    const [ada, ben, cy] = [await user("ada"), await user("ben"), await user("cy")];
    const team = await ctx.db.insert("teams", { name: "one", created_at: 1 } as any);
    for (const user_id of [ada, ben]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.patch(ada, { team_id: team } as any);
    const id = await db.insert("conversations", {
      user_id: ada, team_id: team, agent_type: "claude_code", session_id: "s1", title: "Secret title", project_path: "/w/secret", short_id: "jx7abcd",
      started_at: Date.now() - 1000, updated_at: Date.now(), message_count: 1, status: "active", ...conv,
    } as any);
    return { ada, ben, cy, team, conv: id };
  });
  const run = <T,>(fn: (ctx: any) => Promise<T>) => t.run(fn as any) as Promise<T>;
  return { t, ...ids, run, as: (id: any) => t.withIdentity({ subject: `${id}|s` }) };
}

describe("team events on a profile", () => {
  const events = (w: Awaited<ReturnType<typeof world>>) => w.run(async (ctx) => {
    for (const [event_type, title] of [["commit_pushed", "Secret commit"], ["session_started", "Secret title"]]) {
      await ctx.db.insert("team_activity_events", {
        team_id: w.team, actor_user_id: w.ada, event_type, title, timestamp: Date.now(), related_conversation_id: w.conv, metadata: { git_branch: "secret-branch" },
      });
    }
    await ctx.db.insert("team_activity_events", { team_id: w.team, actor_user_id: w.ada, event_type: "commit_pushed", title: "Team commit", timestamp: Date.now() });
  });
  const seen = async (w: Awaited<ReturnType<typeof world>>, who: any) => JSON.stringify([
    await w.as(who).query(api.users.getUserAbstractActivity, { user_id: w.ada }),
    await w.as(who).query(api.users.getUserAbstractActivity, { user_id: w.ada, team_id: w.team }),
    await w.as(who).query(api.users.getUserProfileFeed, { user_id: w.ada, team_id: w.team, paginationOpts: { numItems: 20, cursor: null } }),
  ]);

  test("a stranger reads none", async () => {
    const w = await world({ is_private: false });
    await events(w);
    expect(await seen(w, w.cy)).not.toMatch(/ecret|Team commit/);
  });
  test("a teammate reads those of shared sessions and of none", async () => {
    const w = await world({ is_private: true });
    await events(w);
    const text = await seen(w, w.ben);
    expect(text).toContain("Team commit");
    expect(text).not.toMatch(/ecret/);
    await w.run((ctx) => ctx.db.patch(w.conv, { is_private: false }));
    expect(await seen(w, w.ben)).toContain("Secret commit");
    expect(await seen(w, w.ada)).toContain("Secret commit");
  });
});

test("typed prompts show only where the session's content is shared", async () => {
  const w = await world({ is_private: false, team_visibility: "summary" });
  await w.run(async (ctx) => {
    const message_id = await ctx.db.insert("messages", { conversation_id: w.conv, message_uuid: "m1", role: "user", content: "typed secret", timestamp: NOON });
    await ctx.db.insert("user_sends", { user_id: w.ada, team_id: w.team, conversation_id: w.conv, message_id, timestamp: NOON, words: 2, text: "typed secret" });
  });
  const seen = async (who: any) => JSON.stringify([
    await w.as(who).query(api.userSends.teamDay, { team_id: w.team, date: DAY }),
    await w.as(who).query(api.users.getUserProfileFeed, { user_id: w.ada, team_id: w.team, paginationOpts: { numItems: 20, cursor: null } }),
  ]);
  expect(await seen(w.ada)).toContain("typed secret");
  expect(await seen(w.ben)).not.toContain("typed secret");
  await w.run((ctx) => ctx.db.patch(w.conv, { team_visibility: "full" }));
  expect((await seen(w.ben)).split('"typed secret"')).toHaveLength(3);
});

test("a message that names a session shows its details only to someone who may see it", async () => {
  const w = await world({ is_private: true });
  await w.run(async (ctx) => {
    const mine = await ctx.db.insert("conversations", {
      user_id: w.cy, agent_type: "claude_code", session_id: "s2", title: "Mine", short_id: "jx7mine", started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true,
    });
    await ctx.db.insert("pending_messages", {
      conversation_id: mine, from_user_id: w.cy, owner_user_id: w.cy, status: "delivered", retry_count: 0, created_at: Date.now(),
      content: `<session-message from="jx7abcd">\nx\n</session-message>`,
    });
  });
  const threads = await w.as(w.cy).query(api.sessionThreads.listSessionThreads, {});
  expect(threads.links).toHaveLength(1);
  expect(JSON.stringify(threads.nodes)).not.toMatch(/ecret/);
  expect(threads.nodes.find((n: any) => n.short_id === "jx7abcd")).toMatchObject({ resolved: false, user_id: null });
  expect(threads.nodes.find((n: any) => n.short_id === "jx7mine")).toMatchObject({ title: "Mine", resolved: true });
});

describe("the bell", () => {
  const notify = (w: Awaited<ReturnType<typeof world>>) => w.run(async (ctx) => {
    for (const [type, message] of [["session_activity", "secret reply"], ["team_session_start", "secret first prompt"]]) {
      await ctx.db.insert("notifications", { recipient_user_id: w.ben, type, conversation_id: w.conv, actor_user_id: w.ada, message, read: false, created_at: Date.now() });
    }
    await ctx.db.insert("notifications", {
      recipient_user_id: w.ben, type: "mention", conversation_id: w.conv, actor_user_id: w.ada, message: "ada mentioned you on a.ts:3",
      entity_type: "code", entity_id: "c1", read: false, created_at: Date.now(),
    });
  });
  const bell = async (w: Awaited<ReturnType<typeof world>>) => JSON.stringify(await w.as(w.ben).query(api.notifications.list, {}));
  const patch = (w: Awaited<ReturnType<typeof world>>, fields: any) => w.run((ctx) => makeSessionStartsDb(ctx.db, ctx.db).patch(w.conv, fields));

  test("stops telling a session's words and name once it is private", async () => {
    const w = await world({ is_private: false });
    await notify(w);
    expect(await bell(w)).toMatch(/secret reply.*Secret title|Secret title.*secret reply/);
    await patch(w, { is_private: true });
    const after = await bell(w);
    expect(after).not.toMatch(/ecret/);
    expect(after).toContain("ada mentioned you on a.ts:3");
  });
  test("keeps the name and not the words at summary level", async () => {
    const w = await world({ is_private: false });
    await notify(w);
    await patch(w, { team_visibility: "summary" });
    const after = await bell(w);
    expect(after).toContain("Secret title");
    expect(after).not.toMatch(/secret (reply|first)/);
  });
  test("closes when the reader leaves the team, and stays open to an assigned owner", async () => {
    const w = await world({ is_private: true });
    await notify(w);
    await patch(w, { owner_user_id: w.ben });
    expect(await bell(w)).toContain("secret reply");
    await patch(w, { owner_user_id: undefined, is_private: false });
    expect(await bell(w)).toContain("secret reply");
    await w.run(async (ctx) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === w.ben) await ctx.db.delete(m._id); });
    expect(await bell(w)).not.toMatch(/ecret/);
  });
});

test("a session's row in the inbox names its plan and task only to someone who may open them", async () => {
  const w = await world({ is_private: false });
  await w.run(async (ctx) => {
    const own = { user_id: w.ada, workspace: `user:${w.ada}`, created_at: 1, updated_at: 1, status: "active" };
    const plan = await ctx.db.insert("plans", { ...own, short_id: "pl-1", title: "Private plan" });
    const task = await ctx.db.insert("tasks", { ...own, status: "open", short_id: "ct-1", title: "Private task", task_type: "task", priority: "medium" });
    await makeSessionStartsDb(ctx.db, ctx.db).patch(w.conv, { owner_user_id: w.ben, active_plan_id: plan, active_task_id: task });
    await ctx.db.insert("session_owners", { conversation_id: w.conv, user_id: w.ben, added_by: w.ada, added_at: 1 });
  });
  const rows = async (who: any) => JSON.stringify(await w.as(who).query(api.conversations.getInboxSessionsByIds, { ids: [w.conv] } as any));
  expect(await rows(w.ben)).toContain("Secret title");
  expect(await rows(w.ben)).not.toMatch(/Private (plan|task)/);
  expect(await rows(w.ada)).toMatch(/Private plan/);
  await w.run(async (ctx) => { for (const t of ["plans", "tasks"]) for (const r of await ctx.db.query(t).collect()) await ctx.db.patch(r._id, { workspace: `team:${w.team}` }); });
  expect(await rows(w.ben)).toMatch(/Private plan/);
});
