// `cast decide stale --user` (staleCards.forCli): an admin counts a teammate's stale cards only where they may read
// them, so the teammate's personal or other-team cards never show up in the admin's count.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const NOW = Date.now();
const H = 3_600_000;
const TOKEN = "stale-cards-admin-token";

test("--user counts a teammate's re-asked card in the shared team, never one from their personal session", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: bea, team_id: acme, role: "member", joined_at: 1 } as any);
    const session = (team: boolean, short_id: string) => ctx.db.insert("conversations", {
      user_id: bea, ...(team ? { team_id: acme, is_private: false, team_visibility: "full" } : { is_private: true }),
      agent_type: "claude_code", session_id: short_id, short_id, title: "asking", started_at: NOW, updated_at: NOW, message_count: 1, status: "active",
    } as any);
    // In each session Bea approved a question, then was asked it again.
    for (const [conv, first, again] of [[await session(true, "jx7team"), "sd-1", "sd-2"], [await session(false, "jx7mine"), "sd-3", "sd-4"]] as const) {
      const card = (short_id: string, created_at: number, extra: object) => ctx.db.insert("session_decisions", {
        conversation_id: conv, session_id: "s", user_id: bea, asked_user_ids: [bea], short_id, question: "Land it?",
        options: [{ label: "Approve merge" }, { label: "Drop" }], blocking: true, created_at, ...extra,
      } as any);
      await card(first, NOW - 3 * H, { status: "answered", answer_index: 0, resolved_at: NOW - 2 * H, resolved_by: bea });
      const id = await card(again, NOW - H, { status: "pending" });
      await ctx.db.insert("decision_inbox", { decision_id: id, user_id: bea, status: "pending", created_at: NOW - H } as any);
    }
  });
  const read = await t.query(api.staleCards.forCli, { api_token: TOKEN, user: "Bea", from: 0, to: 0, pending: true });
  expect(read).toMatchObject({ person: { name: "Bea" }, read: 1 });
  expect((read as any).stale.map((s: any) => [s.short_id, s.kind, s.after])).toEqual([["sd-2", "reasked", "sd-1"]]);
  expect(await t.query(api.staleCards.forCli, { api_token: TOKEN, user: "Cy", from: 0, to: 0, pending: true })).toEqual({ error: "--user Cy: nobody by that name, email or @handle in a team you administer" });
});
