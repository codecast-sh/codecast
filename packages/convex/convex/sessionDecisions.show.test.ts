// `cast decide show` reads one card whole: its context (what the choice turns on, a CLI-edit card's CI files) too.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "d".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

test("show hands the CLI the card's context; the list rows leave it out", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-1", short_id: "jx7shw1", title: "CI",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    } as any);
  });
  const context = "CI files it edits: .github/workflows/ci.yml\n\nShould CI run it?";
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-1", question: "Let the change edit CI?", context_md: context,
    options: [{ label: "Yes", description: "x" }, { label: "No", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  const shown = await t.query(api.sessionDecisions.showForCli, { api_token: TOKEN, decision_id: asked.id });
  expect(shown.decision.context_md).toBe(context);
  const listed = await t.mutation(api.sessionDecisions.listForSession, { api_token: TOKEN, mine: true });
  expect(listed.decisions.find((d: any) => String(d.id) === asked.id)).not.toHaveProperty("context_md");
});
