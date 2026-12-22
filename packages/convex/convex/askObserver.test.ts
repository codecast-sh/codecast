import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
setDefaultTimeout(60_000);

const NOW = Date.now();
let calls = 0;
const realFetch = globalThis.fetch;
const realKey = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  calls = 0;
  process.env.ANTHROPIC_API_KEY = "test-key";
  globalThis.fetch = (async () => {
    calls++;
    // No usable summary means no unrelated session-insight model call follows.
    return new Response(JSON.stringify({ content: [{ type: "text", text: "VERDICT: done\nSUMMARY: " }], usage: { input_tokens: 100, output_tokens: 5 }, stop_reason: "end_turn" }), { status: 200 });
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = realKey;
});

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", ask_observer_enabled: true } as any);
    const conv = await ctx.db.insert("conversations", {
      short_id: "jx7obsv", user_id: user, owner_user_id: user, is_private: true, agent_type: "claude_code", status: "active", session_id: "s-obs",
      started_at: NOW - 600_000, updated_at: NOW - 60_000, message_count: 4, title: "Migrate auth",
    } as any);
    const msg = async (role: "user" | "assistant", content: string, at: number) =>
      ctx.db.insert("messages", { conversation_id: conv, role, content, timestamp: at, message_uuid: `m-${at}` } as any);
    const ask = await msg("assistant", "Before I drop the old table: should I keep a backup of the sessions table, or is it fine to delete it outright?", NOW - 50_000);
    await msg("user", "carry on with the migration", NOW - 40_000);
    await msg("assistant", "Migrated the auth tables and updated the readers. Tests pass.", NOW - 30_000);
    return { user, conv, ask };
  });
  return { t, ...ids };
}

test("a legacy opt-in makes only the settle call and old suggestions stay out of the feed", async () => {
  const { t, conv, user, ask } = await setup();
  await t.run(async (ctx) => {
    await ctx.db.insert("session_decisions", {
      user_id: user, conversation_id: conv, session_id: "s-obs", question: "Keep a backup?",
      status: "suggested", options: [], blocking: false, silent: true, created_at: NOW,
      asked_user_ids: [], observer: { fingerprint: "backup", state: "open", at: NOW, evidence: [String(ask)] },
    } as any);
  });
  await t.action(internal.idleSummary.generateIdleSummary, { conversation_id: conv });
  expect(calls).toBe(1);
  const viewer = t.withIdentity({ subject: String(user) + "|test" });
  expect(await viewer.query(api.sessionDecisions.listForUser, {})).toEqual([]);
});
