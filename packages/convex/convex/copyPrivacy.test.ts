import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

// A session that carries another session's words (a fork, an agent switch, a
// handoff, a restored row) is never open to more people than the original.

type Conv = Record<string, unknown>;

async function world(original: Conv, opts: { membership?: string; folderTeam?: "same" | "other" } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name}@example.test` } as any);
    const [ada, ben, cy] = [await user("ada"), await user("ben"), await user("cy")];
    const team = await ctx.db.insert("teams", { name: "one", created_at: now } as any);
    const other = await ctx.db.insert("teams", { name: "two", created_at: now } as any);
    const join = (user_id: any, team_id: any) =>
      ctx.db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: now, visibility: opts.membership ?? "full" } as any);
    await join(ada, team); await join(ben, team); await join(ben, other); await join(cy, other);
    for (const user_id of [ada, ben]) {
      await ctx.db.insert("directory_team_mappings", {
        user_id, path_prefix: "/w/app", team_id: opts.folderTeam === "other" && user_id === ben ? other : team, auto_share: true, created_at: now,
      } as any);
    }
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "11111111-1111-4111-8111-111111111111", title: "Payroll", project_path: "/w/app",
      git_root: "/w/app", started_at: now - 1000, updated_at: now, message_count: 1, status: "active", team_id: team, ...original,
    } as any);
    await ctx.db.patch(conv, { short_id: String(conv).slice(0, 7) } as any);
    await ctx.db.insert("messages", { conversation_id: conv, message_uuid: "m1", role: "user", content: "salaries", timestamp: now - 900 } as any);
    return { ada, ben, cy, team, other, conv };
  });
  const as = (id: any) => t.withIdentity({ subject: `${id}|s` });
  const row = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const reads = async (who: any, id: any) =>
    (await as(who).query(api.conversations.listMessages, { conversation_id: String(id), paginationOpts: { numItems: 5, cursor: null } })).page.length > 0;
  return { t, ...ids, as, row, reads };
}

const locked = { is_private: true, team_visibility: "private" };

describe("a fork is never more open than its original", () => {
  test("your own private session forks private in a folder shared with the team", async () => {
    const w = await world(locked);
    const { conversation_id } = await w.as(w.ada).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv) });
    expect(await w.row(conversation_id)).toMatchObject(locked);
    expect(await w.reads(w.ben, conversation_id)).toBe(false);
  });

  test("a session never shared, though its folder is now, forks private and stays so", async () => {
    const w = await world({ is_private: true });
    const { conversation_id } = await w.as(w.ada).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv) });
    expect(await w.row(conversation_id)).toMatchObject(locked);
  });

  test("a co-owner's fork of a private session stays private", async () => {
    const w = await world(locked);
    await w.t.run((ctx) => ctx.db.patch(w.conv, { owner_user_id: w.ben } as any));
    const { conversation_id } = await w.as(w.ben).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv) });
    expect(await w.row(conversation_id)).toMatchObject({ user_id: w.ben, ...locked });
    expect(await w.reads(w.ada, conversation_id)).toBe(false);
  });

  test("a teammate's folder rule for another team does not carry the session there", async () => {
    const w = await world({ is_private: false, auto_shared: true }, { folderTeam: "other" });
    const { conversation_id } = await w.as(w.ben).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv) });
    expect(await w.row(conversation_id)).toMatchObject(locked);
    expect(await w.reads(w.cy, conversation_id)).toBe(false);
  });

  test("a session shared as a summary forks, and switches agent, as a summary", async () => {
    for (const extra of [{}, { target_agent_type: "codex" as const }]) {
      const w = await world({ is_private: false, team_visibility: "summary" });
      const { conversation_id } = await w.as(w.ada).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv), ...extra });
      expect(await w.row(conversation_id)).toMatchObject({ is_private: false, team_visibility: "summary" });
      expect(await w.reads(w.ben, conversation_id)).toBe(false);
    }
  });

  test("an agent switch of a private session keeps the lock", async () => {
    const w = await world(locked);
    const { conversation_id } = await w.as(w.ada).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv), target_agent_type: "codex" });
    expect(await w.row(conversation_id)).toMatchObject(locked);
  });

  test("a shared session still forks shared", async () => {
    const w = await world({ is_private: false, auto_shared: true });
    for (const who of [w.ada, w.ben]) {
      const { conversation_id } = await w.as(who).mutation(api.conversations.forkFromMessage, { conversation_id: String(w.conv) });
      expect(await w.row(conversation_id)).toMatchObject({ is_private: false, team_id: w.team, auto_shared: true });
      expect(await w.reads(who === w.ada ? w.ben : w.ada, conversation_id)).toBe(true);
    }
  });

  test("a fork the daemon registers follows the original's lock", async () => {
    const w = await world(locked);
    const id = await w.as(w.ada).mutation(api.conversations.createConversation, {
      user_id: w.ada, agent_type: "claude_code", session_id: "22222222-2222-4222-8222-222222222222", project_path: "/w/app", git_root: "/w/app",
      fork: { from: w.conv, at_uuid: "m1", copied: 1 },
    });
    expect(await w.row(id)).toMatchObject(locked);
    const byMessage = await w.as(w.ada).mutation(api.conversations.createConversation, {
      user_id: w.ada, agent_type: "claude_code", session_id: "33333333-3333-4333-8333-333333333333", project_path: "/w/app", git_root: "/w/app",
      parent_message_uuid: "m1",
    });
    expect(await w.row(byMessage)).toMatchObject(locked);
  });
});

test("a handoff of a private session starts private", async () => {
  const w = await world(locked);
  const created = await w.as(w.ada).mutation((api as any).spawn.createSessionFromCli, {
    prompt: "Continue: salaries", project_path: "/w/app", git_root: "/w/app", agent_type: "claude_code",
    spawner_session: String(w.conv), handoff_from_session: String(w.conv),
  });
  expect(await w.row(created.conversation_id)).toMatchObject(locked);
});

test("a fork's reader sees no words of an original they cannot open", async () => {
  const w = await world(locked);
  const fork = await w.t.run(async (ctx) => {
    const now = Date.now();
    await ctx.db.insert("messages", { conversation_id: w.conv, message_uuid: "m2", role: "user", content: "the private next prompt", timestamp: now - 800 } as any);
    const id = await ctx.db.insert("conversations", {
      user_id: w.ada, agent_type: "claude_code", session_id: "fork-1", started_at: now, updated_at: now, message_count: 1, status: "active",
      team_id: w.team, is_private: false, forked_from: w.conv, parent_message_uuid: "m1",
    } as any);
    await ctx.db.insert("messages", { conversation_id: id, message_uuid: "m1", role: "user", content: "salaries", timestamp: now - 900 } as any);
    return id;
  });
  const seen = (who: any) => w.as(who).query(api.conversations.getConversationWithMeta, { conversation_id: String(fork) });
  expect(JSON.stringify(await seen(w.ada))).toContain("the private next prompt");
  const teammate = await seen(w.ben);
  expect(teammate).toBeTruthy();
  expect(JSON.stringify(teammate)).not.toContain("the private next prompt");
});

test("the public directory drops a session whose link is off", async () => {
  const w = await world({ is_private: false, share_token: "tok-1" });
  await w.as(w.ada).mutation(api.conversations.publishToDirectory, { conversation_id: w.conv, title: "Payroll run" });
  const listed = () => w.t.query(api.conversations.listPublicConversations, { search: "salaries" });
  expect(await listed()).toHaveLength(1);
  await w.t.run((ctx) => ctx.db.patch(w.conv, { share_token: undefined } as any));
  expect(await listed()).toEqual([]);
});
