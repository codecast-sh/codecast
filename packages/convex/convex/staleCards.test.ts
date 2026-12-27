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

test("a dismissed card is settled elsewhere when the person's own words answered it a sitting before, and declined otherwise", async () => {
  const t = convexTest(schema, allModules);
  const M = 60_000;
  await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, is_private: true, agent_type: "claude_code", session_id: "s", short_id: "jx7ask", title: "asking", started_at: NOW, updated_at: NOW, message_count: 1, status: "active",
    } as any);
    const storage_id = await ctx.storage.store(new Blob(["<p>page</p>"]));
    const page = await ctx.db.insert("artifacts", { slug: "pg1", user_id: ada, title: "case", storage_id, size: 11, version: 1, created_at: NOW - 5 * H, updated_at: NOW - 5 * H } as any);
    const dismissed = async (short_id: string, created_at: number, resolved_at: number, extra: object = {}) => {
      const id = await ctx.db.insert("session_decisions", {
        conversation_id: conv, session_id: "s", user_id: ada, asked_user_ids: [ada], short_id, question: `Which one? ${short_id}`,
        options: [{ label: "One" }, { label: "Two" }], blocking: true, created_at, status: "dismissed", resolved_at, resolved_by: ada, ...extra,
      } as any);
      await ctx.db.insert("decision_inbox", { decision_id: id, user_id: ada, status: "done", status_at: resolved_at, created_at } as any);
    };
    const prompt = (timestamp: number, content: string) => ctx.db.insert("messages", { conversation_id: conv, role: "user", content, timestamp, nav_prompt: true } as any);
    // sd-1: answered on its page 17 minutes before it was dismissed (sd-7325).
    await dismissed("sd-1", NOW - 4 * H, NOW - 3 * H, { report_slug: "pg1" });
    await ctx.db.insert("artifact_comments", { artifact_id: page, batch_id: "b", author_name: "Ada", author_user_id: ada, text: "Option one, please.", version: 1, status: "open", delivered: false, created_at: NOW - 3 * H - 17 * M } as any);
    // sd-2: a reply typed in its thread 16 seconds before the dismissal: one sitting (sd-6217).
    await dismissed("sd-2", NOW - 2.5 * H, NOW - 2 * H);
    await prompt(NOW - 2 * H - 16_000, "Actually, find me a corkboard map instead.");
    // sd-3: only another session wrote while it waited, and the person dismissed a card that was never theirs (sd-6837).
    await dismissed("sd-3", NOW - 1.5 * H, NOW - H);
    await prompt(NOW - 1.4 * H, '<session-message from="jx7w">\nD5 holding.\n</session-message>');
    // sd-4: asked of Ada from Bea's session; Bea typed in her own thread long before Ada dismissed it.
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const beas = await ctx.db.insert("conversations", {
      user_id: bea, is_private: true, agent_type: "claude_code", session_id: "s2", short_id: "jx7bea", title: "bea's", started_at: NOW, updated_at: NOW, message_count: 1, status: "active",
    } as any);
    const id = await ctx.db.insert("session_decisions", {
      conversation_id: beas, session_id: "s2", user_id: bea, asked_user_ids: [ada], short_id: "sd-4", question: "Which one? sd-4",
      options: [{ label: "One" }, { label: "Two" }], blocking: true, created_at: NOW - 0.9 * H, status: "dismissed", resolved_at: NOW - 0.5 * H, resolved_by: ada,
    } as any);
    await ctx.db.insert("decision_inbox", { decision_id: id, user_id: ada, status: "done", status_at: NOW - 0.5 * H, created_at: NOW - 0.9 * H } as any);
    await ctx.db.insert("messages", { conversation_id: beas, role: "user", content: "Go with option two.", timestamp: NOW - 0.8 * H, nav_prompt: true } as any);
  });
  const read = await t.query(api.staleCards.forCli, { api_token: TOKEN, from: NOW - 5 * H, to: NOW });
  expect((read as any).stale.map((s: any) => [s.short_id, s.kind, s.from])).toEqual([["sd-1", "dismissed_settled", NOW - 3 * H - 17 * M]]);
});

test("a card waiting past its own time is sent only to a cast that knows the kind", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const conv = await ctx.db.insert("conversations", { user_id: ada, is_private: true, agent_type: "claude_code", session_id: "s", short_id: "jx7ask", title: "asking", started_at: NOW, updated_at: NOW, message_count: 1, status: "active" } as any);
    const id = await ctx.db.insert("session_decisions", { conversation_id: conv, session_id: "s", user_id: ada, asked_user_ids: [ada], short_id: "sd-1", question: "Which room?", options: [{ label: "One" }, { label: "Two" }], blocking: true, created_at: NOW - 5 * H, status: "pending", until: { at: NOW - 2 * H } } as any);
    await ctx.db.insert("decision_inbox", { decision_id: id, user_id: ada, status: "pending", created_at: NOW - 5 * H } as any);
  });
  const kinds = async (extra: object) => ((await t.query(api.staleCards.forCli, { api_token: TOKEN, from: 0, to: 0, pending: true, ...extra })) as any).stale.map((s: any) => s.kind);
  expect(await kinds({})).toEqual([]);
  expect(await kinds({ time_passed: true })).toEqual(["time_passed"]);
});
