// Giving a stack to a role lets the role answer its cards, so a signed-in person does it, never an API token, which
// every agent session holds (decisionStacks delegateNeedsPerson). The rest of a stack's policy stays open to both.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const NOW = Date.now();
const TOKEN = "stack-delegate-token";

async function world() {
  const t = convexTest(schema, allModules);
  const ada = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    await ctx.db.insert("org_roles", { short_id: "or-1", handle: "lead", name: "Lead", status: "active", scope_user_id: user, host_user_id: user, scope: {}, workspace: `user:${user}`, created_by: user, created_at: NOW, updated_at: NOW } as any);
    return user;
  });
  const grants = () => t.run(async (ctx) => (await ctx.db.query("decision_grants").collect()).length);
  return { t, as: t.withIdentity({ subject: `${ada}|session` }), grants };
}

test("an API token cannot give a stack to a role, at its creation or after, and may set the rest", async () => {
  const { t, as, grants } = await world();
  const refused = { error: expect.stringContaining("Only a signed-in person") };
  expect(await t.mutation(api.decisionStacks.createStack, { api_token: TOKEN, title: "Launch", delegate: "@lead" })).toMatchObject(refused);
  const stack: any = await t.mutation(api.decisionStacks.createStack, { api_token: TOKEN, title: "Launch" });
  expect(await t.mutation(api.decisionStacks.setStackPolicy, { api_token: TOKEN, stack: stack.short_id, delegate: "@lead", due_at: NOW })).toMatchObject(refused);
  expect(await grants()).toBe(0);
  expect((await t.mutation(api.decisionStacks.setStackPolicy, { api_token: TOKEN, stack: stack.short_id, due_at: NOW }) as any).policy.due_at).toBe(NOW);
  // The person, on the stack's page.
  const given: any = await as.mutation(api.decisionStacks.setStackPolicy, { stack: stack.short_id, delegate: "@lead" });
  expect(given.error).toBeUndefined();
  expect(await grants()).toBeGreaterThan(0);
});
