// users.model_preferences: a person's starred, hidden and ordered models per
// client. The server is where the bounds and the id shape are enforced, so a
// write that breaks them changes nothing.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

async function setup() {
  const t = convexTest(schema, allModules);
  const me = await t.run(async (ctx) => ctx.db.insert("users", { name: "Me", default_models: { claude: "opus" } }));
  const other = await t.run(async (ctx) => ctx.db.insert("users", { name: "Other" }));
  const as = (id: Id<"users">) => t.withIdentity({ subject: `${id}|session` });
  const row = (id: Id<"users">) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  return { t, me, other, as, row };
}

describe("updateModelPreference", () => {
  test("stores one client's preference and leaves the others and the default pin alone", async () => {
    const { me, as, row } = await setup();
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { starred: ["opus"], hidden: ["haiku"], order: ["sonnet", "opus"] } });
    await as(me).mutation(api.users.updateModelPreference, { agent: "opencode", preference: { hidden: ["openai/gpt-5"] } });
    const user = await row(me);
    expect(user.model_preferences).toEqual({
      claude: { starred: ["opus"], hidden: ["haiku"], order: ["sonnet", "opus"] },
      opencode: { hidden: ["openai/gpt-5"] },
    });
    expect(user.default_models).toEqual({ claude: "opus" });
  });

  test("replaces a client's entry, and null or an emptied one clears it", async () => {
    const { me, as, row } = await setup();
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { starred: ["opus"] } });
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { hidden: ["haiku"] } });
    expect((await row(me)).model_preferences).toEqual({ claude: { hidden: ["haiku"] } });
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { starred: [] } });
    expect((await row(me)).model_preferences).toEqual({});
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { order: ["a"] } });
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: null });
    expect((await row(me)).model_preferences).toEqual({});
  });

  test("a person writes only their own row", async () => {
    const { me, other, as, row } = await setup();
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { starred: ["opus"] } });
    expect((await row(other)).model_preferences).toBeUndefined();
  });

  test("it needs a signed-in person", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.users.updateModelPreference, { agent: "claude", preference: null })).rejects.toThrow("Not authenticated");
  });

  test("a refused write changes nothing", async () => {
    const { me, as, row } = await setup();
    await as(me).mutation(api.users.updateModelPreference, { agent: "claude", preference: { starred: ["opus"] } });
    const bad: Array<[string, any, RegExp]> = [
      ["no-such-client", { starred: ["opus"] }, /Unknown agent client/],
      ["claude", { starred: Array.from({ length: 201 }, (_, i) => `m${i}`) }, /more than 200/],
      ["claude", { starred: ["a".repeat(121)] }, /no model key/],
      ["claude", { hidden: ["bad id"] }, /no model key/],
      ["claude", { hidden: ["https:" + "//host/x"] }, /no model key/],
      ["claude", { order: ["default"] }, /no model key/],
      ["claude", { starred: ["opus"], hidden: ["opus"] }, /both starred and hidden/],
      ["claude", { order: ["opus", "opus"] }, /repeats/],
      ["__proto__", { starred: ["opus"] }, /Unknown agent client/],
    ];
    for (const [agent, preference, why] of bad) {
      await expect(as(me).mutation(api.users.updateModelPreference, { agent, preference })).rejects.toThrow(why);
    }
    expect((await row(me)).model_preferences).toEqual({ claude: { starred: ["opus"] } });
  });

  test("the store dispatch writes it through the same mutation", async () => {
    const { me, as, row } = await setup();
    const { SETTINGS_SIDE_EFFECTS } = await import("./dispatchSettings");
    const ctx = { runMutation: (fn: any, a: any) => as(me).mutation(fn, a) };
    await SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", { starred: ["gpt-6.3-astra"] }]);
    expect((await row(me)).model_preferences).toEqual({ codex: { starred: ["gpt-6.3-astra"] } });
    await expect(SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", { hidden: ["a b"] }])).rejects.toThrow(/no model key/);
    await SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", null]);
    expect((await row(me)).model_preferences).toEqual({});
  });
});
