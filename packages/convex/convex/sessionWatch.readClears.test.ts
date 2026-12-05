// ct-106023: reading a conversation must clear the bell's "new messages" item
// for it. An every-message subscriber gets one session_activity notification
// per batch; when they then open the conversation and read those messages
// (the presence ack, sessionReads.acknowledge), the bell must not keep
// counting that batch as unread news.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

test("reading the conversation marks its session_activity bell item read", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { ben, conv } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: 2 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-1", started_at: now - 600_000,
      updated_at: now - 1_000, message_count: 3, is_private: false, status: "active", team_id: team,
      title: "Broker drafts", project_path: "/repo/mail", watch_flushed_at: now - 3_000,
    } as any);
    await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "One broker draft came in", timestamp: now - 2_000 } as any);
    await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "I stopped both new broker drafts", timestamp: now - 1_000 } as any);
    return { ben, conv };
  });
  const asBen = t.withIdentity({ subject: `${ben}|session` });
  await asBen.mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: "all" });
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });

  const bell = () => t.run(async (ctx) =>
    (await ctx.db.query("notifications").collect()).filter((n) => n.recipient_user_id === ben && n.type === "session_activity"));
  expect(await bell()).toHaveLength(1);
  expect((await bell())[0].read).toBe(false);

  // Ben opens the conversation and reads both messages.
  await asBen.mutation(api.sessionReads.acknowledge, { conversation_id: conv });

  const after = await bell();
  expect(after.filter((n) => !n.read)).toHaveLength(0);
});

test("an ack older than the batch's messages leaves the bell item unread", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { ben, conv } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: 2 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-2", started_at: now - 600_000,
      updated_at: now - 1_000, message_count: 1, is_private: false, status: "active", team_id: team,
      title: "Broker drafts", project_path: "/repo/mail", watch_flushed_at: now - 3_000,
    } as any);
    await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "A new draft", timestamp: now - 1_000 } as any);
    return { ben, conv };
  });
  const asBen = t.withIdentity({ subject: `${ben}|session` });
  await asBen.mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: "all" });
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });

  // Ben's ack covers only up to before the new message landed.
  await asBen.mutation(api.sessionReads.acknowledge, { conversation_id: conv, acknowledged_at: now - 2_000 });

  const rows = await t.run(async (ctx) =>
    (await ctx.db.query("notifications").collect()).filter((n) => n.recipient_user_id === ben && n.type === "session_activity"));
  expect(rows).toHaveLength(1);
  expect(rows[0].read).toBe(false);
});
