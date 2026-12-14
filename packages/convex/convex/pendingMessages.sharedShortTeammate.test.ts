import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const TOKEN = "shared-short-teammate";

// jx7fqs8, 2026-12-14: `cast send jx74a65` meant a teammate's Desk lead
// (jx74a65t) and was refused as the caller's own old in-process subagent
// (jx74a653) that shares the short id.
test("a short id shared by my in-process subagent and a teammate's live session reaches the teammate's", async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const me = await ctx.db.insert("users", { name: "Ashot", emailVerificationTime: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const mate = await ctx.db.insert("users", { name: "Jason", emailVerificationTime: 1 } as any);
    const team = await ctx.db.insert("teams", { name: "Union" } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: mate, team_id: team, role: "member", joined_at: 1 } as any);
    const base = { agent_type: "claude_code", project_path: "/tmp/p", started_at: now, updated_at: now, message_count: 2, status: "active", team_id: team, team_visibility: "full", auto_shared: true };
    const lead = await ctx.db.insert("conversations", { ...base, user_id: mate, session_id: "d0d158f7-0000-4000-8000-000000000001", short_id: "jxdup01" } as any);
    const parent = await ctx.db.insert("conversations", { ...base, user_id: me, session_id: "d0d158f7-0000-4000-8000-000000000002", short_id: "jxpar01" } as any);
    await ctx.db.insert("conversations", { ...base, user_id: me, session_id: "agent-abacc15c2e674bf22", short_id: "jxdup01", parent_conversation_id: parent, is_subagent: true, runs_in_parent: true } as any);
    await ctx.db.insert("conversations", { ...base, user_id: me, session_id: "d0d158f7-0000-4000-8000-000000000003", short_id: "jxsnd01" } as any);
    return { lead };
  });
  const sent = await t.mutation(api.pendingMessages.sendSessionMessage, { to: "jxdup01", from: "jxsnd01", body: "heads-up", api_token: TOKEN });
  const row: any = await t.run((ctx) => ctx.db.get(sent.message_id as any));
  expect(String(row.conversation_id)).toBe(String(ids.lead));
});
