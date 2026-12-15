// Handoff to Device (phoneHandoff.ts): the web or `cast phone` stamps a
// session, the phone claims it once, a stale or unreadable one never opens.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules as modules } from "./testModules.testkit";
import { PHONE_HANDOFF_TTL_MS } from "./phoneHandoff";

async function world() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@example.dev" } as any);
    const other = await ctx.db.insert("users", { name: "Other", email: "other@example.dev" } as any);
    const conv = (user: any, title: string) =>
      ctx.db.insert("conversations", { user_id: user, session_id: title, short_id: `jx7${title}`.slice(0, 7), title, status: "active", is_private: true, started_at: 1, updated_at: 1 } as any);
    return { me, mine: await conv(me, "walk"), theirs: await conv(other, "private") };
  });
  return { t, ...ids, authed: t.withIdentity({ subject: ids.me }) };
}

describe("handoff to device", () => {
  test("the phone opens the handed session once", async () => {
    const { authed, mine } = await world();
    await authed.mutation(api.phoneHandoff.handOff, { conversation_id: mine });
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toEqual({ conversation_id: mine });
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toBeNull();
  });

  test("a later handoff replaces an earlier one", async () => {
    const { t, me, authed, mine } = await world();
    const second = await t.run((ctx) => ctx.db.insert("conversations", { user_id: me, session_id: "b", title: "b", status: "active", is_private: true, started_at: 1, updated_at: 1 } as any));
    await authed.mutation(api.phoneHandoff.handOff, { conversation_id: mine });
    await authed.mutation(api.phoneHandoff.handOff, { conversation_id: second });
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toEqual({ conversation_id: second });
  });

  test("a session the caller cannot open is refused", async () => {
    const { authed, theirs } = await world();
    await expect(authed.mutation(api.phoneHandoff.handOff, { conversation_id: theirs })).rejects.toThrow("No session found");
    await expect(authed.mutation(api.phoneHandoff.handOff, { conversation_id: "stub-123" })).rejects.toThrow("still starting");
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toBeNull();
  });

  test("a handoff left a day is dropped, not opened", async () => {
    const { t, me, authed, mine } = await world();
    await t.run((ctx) => ctx.db.patch(me, { phone_handoff: { conversation_id: mine, at: Date.now() - PHONE_HANDOFF_TTL_MS - 1 } }));
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toBeNull();
    expect((await t.run((ctx) => ctx.db.get(me)))?.phone_handoff).toBeUndefined();
  });

  test("cast phone resolves a short id the caller can open", async () => {
    const { authed, mine, theirs } = await world();
    const result = await authed.mutation(api.phoneHandoff.cliHandOff, { session: "jx7walk" });
    expect(result).toEqual({ short_id: "jx7walk", title: "walk" });
    expect(await authed.mutation(api.phoneHandoff.claim, {})).toEqual({ conversation_id: mine });
    await expect(authed.mutation(api.phoneHandoff.cliHandOff, { session: "jx7priv" })).rejects.toThrow("No session found");
    await expect(authed.mutation(api.phoneHandoff.cliHandOff, { session: theirs })).rejects.toThrow("No session found");
  });
});
