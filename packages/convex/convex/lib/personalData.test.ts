// Personal mail and texts may enter a conversation only when nobody but the
// data's owner can read it: each way someone else could read it blocks.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "../schema";
import { allModules } from "../testModules.testkit";
import { personalDataAccess } from "./personalData";

setDefaultTimeout(120_000);

async function setup(overrides: Record<string, unknown> = {}, opts: { visibility?: string } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" } as any);
    const other = await ctx.db.insert("users", { name: "Sam", email: "sam@example.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", {
      user_id: owner,
      team_id: team,
      role: "member",
      joined_at: 1,
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
    } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: owner,
      session_id: "s1",
      agent_type: "claude_code",
      started_at: 10,
      updated_at: 10,
      message_count: 0,
      status: "active",
      is_private: true,
      ...overrides,
    } as any);
    return { owner, other, team, conv };
  });
  return { t, ...ids };
}

async function check(t: any, convId: any, ownerId: any) {
  return t.run(async (ctx: any) => personalDataAccess(ctx, (await ctx.db.get(convId))!, ownerId));
}

describe("personalDataAccess", () => {
  test("a private session the owner alone holds is allowed", async () => {
    const { t, conv, owner } = await setup();
    expect(await check(t, conv, owner)).toEqual({ ok: true });
  });

  test("a session in a team but marked private is allowed", async () => {
    const { t, conv, owner, team } = await setup();
    await t.run((ctx: any) => ctx.db.patch(conv, { team_id: team, is_private: true }));
    expect(await check(t, conv, owner)).toEqual({ ok: true });
  });

  test("another person's data is refused", async () => {
    const { t, conv, other } = await setup();
    expect(await check(t, conv, other)).toEqual({ ok: false, reason: "not_owner" });
  });

  test("a team-visible session is refused", async () => {
    const { t, conv, owner, team } = await setup({}, { visibility: "full" });
    await t.run((ctx: any) => ctx.db.patch(conv, { team_id: team, is_private: false }));
    expect(await check(t, conv, owner)).toEqual({ ok: false, reason: "team_visible" });
  });

  test("a share link is refused", async () => {
    const { t, conv, owner } = await setup({ share_token: "tok" });
    expect(await check(t, conv, owner)).toEqual({ ok: false, reason: "share_link" });
  });

  test("a public profile pin is refused", async () => {
    const { t, conv, owner } = await setup({ profile_pinned_at: 5 });
    expect(await check(t, conv, owner)).toEqual({ ok: false, reason: "public_profile" });
  });

  test("a co-owner is refused, the owner's own owner row is not", async () => {
    const { t, conv, owner, other } = await setup();
    await t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: conv, user_id: owner, added_by: owner, added_at: 1 }));
    expect(await check(t, conv, owner)).toEqual({ ok: true });
    await t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: conv, user_id: other, added_by: owner, added_at: 2 }));
    expect(await check(t, conv, owner)).toEqual({ ok: false, reason: "co_owned" });
  });

  test("a team that owns the session is refused", async () => {
    const { t, conv, owner, team } = await setup();
    await t.run((ctx: any) => ctx.db.insert("session_team_owners", { conversation_id: conv, team_id: team, added_by: owner, added_at: 1 } as any));
    expect(await check(t, conv, owner)).toEqual({ ok: false, reason: "team_owned" });
  });
});
