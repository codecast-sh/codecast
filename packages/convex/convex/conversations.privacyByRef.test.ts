// `cast private <session>` names a session by whatever its reader has: the
// short id every listing prints, the full conversation id, or the agent's own
// session uuid.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const TOKEN = "m".repeat(64);
const UUID = "0b6f7a52-1c9e-4b7e-9a53-2f1f0c6f1d11";

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Alex" } as any);
    const teammate = await ctx.db.insert("users", { name: "Sam" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any);
    for (const user of [owner, teammate]) {
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
    }
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    const shared = (user: any, session: string, short: string) => ctx.db.insert("conversations", {
      user_id: user, team_id: team, session_id: session, short_id: short, agent_type: "claude_code", status: "active",
      is_private: false, started_at: 1, updated_at: 1, message_count: 1,
    } as any);
    return { mine: await shared(owner, UUID, "jx7mine"), theirs: await shared(teammate, "their-session", "jx7them") };
  });
  const setPrivate = (ref: string, is_private = true) =>
    t.mutation(api.conversations.setPrivacyBySessionId, { session_id: ref, is_private, api_token: TOKEN });
  const isPrivate = (id: any) => t.run(async (ctx) => ((await ctx.db.get(id)) as any).is_private);
  const addMine = (session: string, short: string) => t.run(async (ctx) => {
    const { _id, _creationTime, ...row } = (await ctx.db.get(ids.mine)) as any;
    return ctx.db.insert("conversations", { ...row, session_id: session, short_id: short });
  });
  return { t, ...ids, setPrivate, isPrivate, addMine };
}

test("a short id marks the caller's session private, and --remove shares it again", async () => {
  const s = await setup();
  await s.setPrivate("jx7mine");
  expect(await s.isPrivate(s.mine)).toBe(true);
  await s.setPrivate("jx7mine", false);
  expect(await s.isPrivate(s.mine)).toBe(false);
});

test("the full conversation id and the session uuid name it too", async () => {
  for (const ref of [(s: any) => String(s.mine), () => UUID]) {
    const s = await setup();
    await s.setPrivate(ref(s));
    expect(await s.isPrivate(s.mine)).toBe(true);
  }
});

test("a short id two of the caller's sessions share is refused with both named, and the longer id picks one", async () => {
  const s = await setup();
  const twin = await s.addMine("second-uuid", "jx7mine");
  await expect(s.setPrivate("jx7mine")).rejects.toThrow("jx7mine names 2 of your sessions");
  expect([await s.isPrivate(s.mine), await s.isPrivate(twin)]).toEqual([false, false]);
  await s.setPrivate(String(twin));
  expect([await s.isPrivate(s.mine), await s.isPrivate(twin)]).toEqual([false, true]);
});

test("`cast sharing session` takes a short id over HTTP", async () => {
  const s = await setup();
  const res = await s.t.fetch("/cli/sharing/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: TOKEN, conversation_id: "jx7mine", is_private: true }),
  });
  expect(await res.text()).not.toContain("error");
  expect(await s.isPrivate(s.mine)).toBe(true);
});

test("a teammate's short id is refused and their session stays shared", async () => {
  const s = await setup();
  await expect(s.setPrivate("jx7them")).rejects.toThrow("Conversation not found: jx7them");
  expect(await s.isPrivate(s.theirs)).toBe(false);
});
