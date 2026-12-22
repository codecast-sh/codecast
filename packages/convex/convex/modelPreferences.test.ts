// users.model_preferences: a person's starred, hidden and ordered models per
// client. A write is one operation applied to the stored row, so a device that
// never saw another device's arrangement cannot erase it, and the bounds and the
// id shape are enforced on the result: a write that breaks them changes nothing.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { AGENT_MODEL_CONFIG, listedModels } from "@codecast/shared/contracts";
import { applyModelPreference } from "@codecast/shared/contracts/modelPreferences";

async function setup() {
  const t = convexTest(schema, allModules);
  const me = await t.run(async (ctx) => ctx.db.insert("users", { name: "Me", default_models: { claude: "opus" } }));
  const other = await t.run(async (ctx) => ctx.db.insert("users", { name: "Other" }));
  const as = (id: Id<"users">) => t.withIdentity({ subject: `${id}|session` });
  const row = (id: Id<"users">) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  return { t, me, other, as, row };
}

describe("updateModelPreference", () => {
  const send = (as: ReturnType<Awaited<ReturnType<typeof setup>>["as"]>, agent: string, op: any) => as.mutation(api.users.updateModelPreference, { agent, op });

  test("applies operations to one client and leaves the others and the default pin alone", async () => {
    const { me, as, row } = await setup();
    const u = as(me);
    await send(u, "claude", { op: "star", key: "opus" });
    await send(u, "claude", { op: "hide", key: "haiku" });
    await send(u, "claude", { op: "move", key: "sonnet", before: "opus", shown: ["opus", "sonnet"] });
    await send(u, "opencode", { op: "hide", key: "openai/gpt-5" });
    const user = await row(me);
    expect(user.model_preferences.claude.starred).toEqual(["opus"]);
    expect(user.model_preferences.claude.hidden).toEqual(["haiku"]);
    expect(user.model_preferences.claude.order).toEqual(["sonnet", "opus"]);
    expect(user.model_preferences.opencode).toEqual({ hidden: ["openai/gpt-5"] });
    expect(user.default_models).toEqual({ claude: "opus" });
  });

  test("an operation repeated, or one that undoes itself, leaves the row right", async () => {
    const { me, as, row } = await setup();
    const u = as(me);
    await send(u, "claude", { op: "star", key: "opus" });
    await send(u, "claude", { op: "star", key: "opus" });
    expect((await row(me)).model_preferences).toEqual({ claude: { starred: ["opus"] } });
    await send(u, "claude", { op: "unstar", key: "opus" });
    await send(u, "claude", { op: "unstar", key: "opus" });
    expect((await row(me)).model_preferences).toEqual({});
  });

  test("a device that never saw the arrangement adds to it and erases nothing (either order)", async () => {
    for (const firstIsStale of [false, true]) {
      const { me, as, row } = await setup();
      const u = as(me);
      const arranger = async () => {
        await send(u, "claude", { op: "star", key: "opus" });
        await send(u, "claude", { op: "hide", key: "haiku" });
        await send(u, "claude", { op: "move", key: "sonnet", before: null, shown: ["opus", "sonnet", "fable"] });
      };
      // The stale writer's screen was built before any of that: it starred fable
      // and moved sonnet above fable on what it showed.
      const stale = async () => {
        await send(u, "claude", { op: "star", key: "fable" });
        await send(u, "claude", { op: "move", key: "fable", before: "sonnet", shown: ["sonnet", "fable"] });
      };
      if (firstIsStale) { await stale(); await arranger(); } else { await arranger(); await stale(); }
      const pref = (await row(me)).model_preferences.claude;
      expect(pref.starred.sort()).toEqual(["fable", "opus"]);
      expect(pref.hidden).toEqual(["haiku"]);
      expect(pref.order).toEqual(expect.arrayContaining(["opus", "sonnet", "fable"]));
    }
  });

  test("a stale move keeps the order another device stored", async () => {
    const { me, as, row } = await setup();
    const u = as(me);
    await send(u, "claude", { op: "move", key: "opus", before: null, shown: ["fable", "opus", "sonnet", "haiku"] });
    await send(u, "claude", { op: "move", key: "haiku", before: "fable", shown: ["fable", "haiku"] });
    const order = (await row(me)).model_preferences.claude.order as string[];
    expect(order.indexOf("haiku")).toBeLessThan(order.indexOf("fable"));
    expect(order).toEqual(expect.arrayContaining(["fable", "opus", "sonnet", "haiku"]));
  });

  test("a move down at the end of the starred group lands where the list showed it, even from a stale device", async () => {
    const { me, as, row } = await setup();
    const u = as(me);
    // Another device did this: Opus up once, then Sonnet and Haiku starred.
    await send(u, "claude", { op: "move", key: "opus", before: "fable", shown: ["fable", "opus", "sonnet", "haiku"], after: null });
    await send(u, "claude", { op: "star", key: "sonnet" });
    await send(u, "claude", { op: "star", key: "haiku" });
    // This device saw Sonnet, Haiku, Opus, Fable and moved Sonnet down: below Haiku, and the unstarred rows stay put.
    await send(u, "claude", { op: "move", key: "sonnet", before: "opus", shown: ["sonnet", "haiku", "opus", "fable"], after: "haiku" });
    const pref = (await row(me)).model_preferences.claude;
    const listed = applyModelPreference(listedModels(AGENT_MODEL_CONFIG.claude), pref).listed.map((m) => m.key);
    expect(listed).toEqual(["default", "haiku", "sonnet", "opus", "fable"]);
    // An older client sends `before` alone: it is accepted, and keeps the order it always had.
    await send(u, "claude", { op: "move", key: "fable", before: "opus", shown: ["haiku", "sonnet", "opus", "fable"] });
    expect(applyModelPreference(listedModels(AGENT_MODEL_CONFIG.claude), (await row(me)).model_preferences.claude).listed.map((m) => m.key)).toEqual(["default", "haiku", "sonnet", "fable", "opus"]);
  });

  test("a person writes only their own row", async () => {
    const { me, other, as, row } = await setup();
    await send(as(me), "claude", { op: "star", key: "opus" });
    expect((await row(other)).model_preferences).toBeUndefined();
  });

  test("it needs a signed-in person", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.users.updateModelPreference, { agent: "claude", op: { op: "star", key: "opus" } })).rejects.toThrow("Not authenticated");
  });

  test("a refused write throws and changes nothing", async () => {
    const { me, as, row } = await setup();
    const u = as(me);
    await send(u, "claude", { op: "star", key: "opus" });
    const bad: Array<[string, any, RegExp]> = [
      ["no-such-client", { op: "star", key: "opus" }, /Unknown agent client/],
      ["__proto__", { op: "star", key: "opus" }, /Unknown agent client/],
      ["claude", { op: "toggle", key: "opus" }, /Unknown model preference operation/],
      ["claude", { op: "star", key: "a".repeat(121) }, /no model key/],
      ["claude", { op: "hide", key: "bad id" }, /no model key/],
      ["claude", { op: "hide", key: "https:" + "//host/x" }, /no model key/],
      ["claude", { op: "star", key: "default" }, /no model key/],
      ["claude", { op: "star", key: "opus", extra: 1 }, /Unknown/],
      ["claude", { op: "move", key: "opus", before: "x", shown: ["opus"] }, /did not show/],
      ["claude", { op: "move", key: "opus", before: null, shown: ["opus", "opus"] }, /repeats/],
      ["claude", null, /object/],
    ];
    for (const [agent, op, why] of bad) {
      await expect(send(u, agent, op), JSON.stringify(op)).rejects.toThrow(why);
    }
    expect((await row(me)).model_preferences).toEqual({ claude: { starred: ["opus"] } });
  });

  test("a full list refuses the next star by throwing, and keeps the list as it was", async () => {
    const { t, me, as, row } = await setup();
    const full = Array.from({ length: 200 }, (_, i) => `m${i}`);
    await t.run(async (ctx) => ctx.db.patch(me, { model_preferences: { claude: { starred: full } } }));
    const u = as(me);
    await expect(send(u, "claude", { op: "star", key: "extra" })).rejects.toThrow(/more than 200/);
    expect((await row(me)).model_preferences.claude.starred).toEqual(full);
    // A star already on the list is not a new one, and unstarring frees a place.
    await send(u, "claude", { op: "star", key: "m3" });
    await send(u, "claude", { op: "unstar", key: "m3" });
    await send(u, "claude", { op: "star", key: "extra" });
    expect((await row(me)).model_preferences.claude.starred).toContain("extra");
  });

  test("the store dispatch writes it through the same mutation", async () => {
    const { me, as, row } = await setup();
    const { SETTINGS_SIDE_EFFECTS } = await import("./dispatchSettings");
    const ctx = { runMutation: (fn: any, a: any) => as(me).mutation(fn, a) };
    await SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", { op: "star", key: "gpt-6.3-astra" }]);
    expect((await row(me)).model_preferences).toEqual({ codex: { starred: ["gpt-6.3-astra"] } });
    await expect(SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", { op: "hide", key: "a b" }])).rejects.toThrow(/no model key/);
    await SETTINGS_SIDE_EFFECTS.setModelPreference(ctx as any, me, ["codex", { op: "unstar", key: "gpt-6.3-astra" }]);
    expect((await row(me)).model_preferences).toEqual({});
  });
});
