// `cast private --check`: who can open one session, read from the session itself.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const TOKEN = "private-check-test";

async function setup(extra: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Me" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1 });
    for (const user_id of [me, mate]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1, visibility: "full" });
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 });
    const session = (user_id: any, name: string, more = {}) => ctx.db.insert("conversations", {
      user_id, team_id: team, session_id: `uuid-${name}`, short_id: `jx7${name}`, title: `The ${name} work`, agent_type: "claude_code",
      status: "active", is_private: true, team_visibility: "private", started_at: 1, updated_at: 1, message_count: 1, ...more,
    });
    return { me, mate, team, mine: await session(me, "mine", extra), theirs: await session(mate, "them") };
  });
  const check = (session: string): Promise<any> => t.query(api.privateSessions.check, { api_token: TOKEN, session });
  return { t, ...ids, check };
}

test("a private session reads as open to nobody, by its short id, session uuid or full id", async () => {
  const w = await setup();
  for (const ref of ["jx7mine", "uuid-mine", String(w.mine)]) {
    expect(await w.check(ref)).toMatchObject({ session_id: "uuid-mine", title: "The mine work", marked: true, team: "none", link: false, people: 0 });
  }
});

test("a shared session says what the team sees, the private mark included when a level overrides it", async () => {
  expect(await (await setup({ is_private: false, team_visibility: undefined })).check("jx7mine")).toMatchObject({ marked: false, team: "content" });
  expect(await (await setup({ team_visibility: "summary" })).check("jx7mine")).toMatchObject({ marked: true, team: "summary" });
  expect(await (await setup({ is_private: false, team_id: undefined })).check("jx7mine")).toMatchObject({ marked: false, team: "none" });
});

test("a share link, an owning team and people let in by name all show", async () => {
  const w = await setup({ share_token: "link" });
  expect(await w.check("jx7mine")).toMatchObject({ link: true, people: 0 });
  await w.t.run(async (ctx: any) => {
    const gone = await ctx.db.insert("users", { name: "Left the team" });
    for (const user_id of [w.mate, gone]) await ctx.db.insert("conversation_read_grants", { conversation_id: w.mine, user_id, granted_by: w.me, source: "mention", created_at: 1 });
    await ctx.db.insert("session_owners", { conversation_id: w.mine, user_id: w.me, added_by: w.me, added_at: 1 });
  });
  expect(await w.check("jx7mine")).toMatchObject({ team: "none", people: 1 });
  await w.t.run((ctx: any) => ctx.db.insert("session_team_owners", { conversation_id: w.mine, team_id: w.team, added_by: w.me, added_at: 1 }));
  expect(await w.check("jx7mine")).toMatchObject({ team: "content" });
});

test("another person's session, or none at all, answers nothing", async () => {
  const w = await setup();
  expect(await w.check("jx7them")).toBeNull();
  expect(await w.check("jx7none")).toBeNull();
  await expect(w.t.query(api.privateSessions.check, { api_token: "wrong", session: "jx7mine" })).rejects.toThrow("Unauthorized");
});
