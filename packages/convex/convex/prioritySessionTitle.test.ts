// A priority's own session carries the priority's title alone, follows a
// rename unless someone renamed the session, and the backfill strips the
// `pri-N` older sessions began with. Synthetic data only.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const ADA = "cc_test_prititle_ada";
const NOW = Date.now();

async function world(sessionTitle: string) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(ADA), name: "cli", created_at: NOW, last_used_at: NOW });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 });
    const ws = `team:${acme}`;
    const p = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-7", title: "Ship the beta", summary: "", status: "active", refs: [], ai_rank: 1,
      first_seen_at: NOW, last_active_at: NOW, written_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "uuid-jx7pri7", short_id: "jx7pri7", title: sessionTitle, title_is_custom: true,
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: true, status: "active", priority_id: p,
    });
    await ctx.db.patch(p, { session_id: conv });
    return { p, conv };
  });
  const title = (): Promise<string> => t.run(async (ctx: any) => (await ctx.db.get(ids.conv)).title);
  const rename = (to: string) => t.mutation((api as any).priorities.cliRename, { api_token: ADA, short_id: "pri-7", title: to });
  return { t, title, rename };
}

test("a rename of the priority carries to its own session", async () => {
  const w = await world("Ship the beta");
  expect(await w.rename("Beta with ten users")).not.toHaveProperty("error");
  expect(await w.title()).toBe("Beta with ten users");
});

test("a session someone renamed keeps its title", async () => {
  const w = await world("My own name for it");
  await w.rename("Beta with ten users");
  expect(await w.title()).toBe("My own name for it");
});

test("the backfill drops the pri-N, catches up a rename, and a second run changes nothing", async () => {
  const w = await world("pri-7 Old beta title");
  const run = (args: Record<string, unknown>) => w.t.mutation((internal as any).prioritySessionTitleBackfill.run, args);
  const dry = await run({});
  expect(dry).toMatchObject({ dryRun: true, retitled: 1 });
  expect(await w.title()).toBe("pri-7 Old beta title");
  await run({ dryRun: false });
  expect(await w.title()).toBe("Ship the beta");
  expect(await run({ dryRun: false })).toMatchObject({ retitled: 0 });
});
