// Opening an existing account from a sign-in that landed on a new, empty one
// (accountEmail.ts): Apple's Hide My Email, or an older account whose address
// was never proven. The mailed code is what opens it, and an account that holds
// anything is never moved.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules as modules } from "./testModules.testkit";
import { sha256Hex } from "./lib/hash";

const MINE = "sam@home.example";
const RELAY = "x1y2@privaterelay.appleid.com";

async function setup(appleEmail = RELAY) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const original = await ctx.db.insert("users", { email: MINE, name: "Sam" } as any);
    await ctx.db.insert("authAccounts", { userId: original, provider: "github", providerAccountId: "42" } as any);
    const team = await ctx.db.insert("teams", { name: "Home", created_at: 1, invite_code: "abc" } as any);
    await ctx.db.insert("team_memberships", { user_id: original, team_id: team, role: "member", joined_at: 1 } as any);
    const fresh = await ctx.db.insert("users", { email: appleEmail, name: "Sam", emailVerificationTime: 1 } as any);
    const apple = await ctx.db.insert("authAccounts", { userId: fresh, provider: "apple-native", providerAccountId: "apple-1", emailVerified: appleEmail } as any);
    return { original, team, fresh, apple };
  });
  return { t, ...ids, authed: t.withIdentity({ subject: ids.fresh }) };
}
type S = Awaited<ReturnType<typeof setup>>;

/** The test cannot read the mailed code, so it sets one it knows. */
const knownCode = (s: S, code = "123456") => s.t.run(async (ctx) => {
  const row = await ctx.db.query("work_email_codes").withIndex("by_user", (q) => q.eq("user_id", s.fresh)).first();
  await ctx.db.patch(row!._id, { code_hash: await sha256Hex(code) });
});
const ownerOf = (s: S): Promise<Id<"users">> => s.t.run(async (ctx) => (await ctx.db.get(s.apple))!.userId as Id<"users">);

describe("connecting an existing account", () => {
  test.each([["a hidden address", RELAY], ["the same, never proven address", MINE]])("an Apple sign-in with %s moves to the account the code proves", async (_label, appleEmail) => {
    const s = await setup(appleEmail);
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
    expect(await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: " Sam@Home.example " })).toEqual({ sent_to: MINE });
    const mail = await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .find((job) => job.name === getFunctionName(internal.teamDiscovery.deliverWorkEmailCode)));
    expect(mail!.args[0]).toMatchObject({ email: MINE, connecting: true });
    expect(await ownerOf(s)).toBe(s.fresh);

    await knownCode(s);
    expect(await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "123456" })).toEqual({ connected: true });
    expect(await ownerOf(s)).toBe(s.original);
    // The empty account keeps no address, so a later sign-in cannot land on it.
    const left = (await s.t.run((ctx) => ctx.db.get(s.fresh)))!;
    expect([left.email, left.emailVerificationTime]).toEqual([undefined, undefined]);
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
  });

  test("a wrong code moves nothing and costs a try", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    expect(await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "999999" })).toMatchObject({ connected: false });
    expect(await ownerOf(s)).toBe(s.fresh);
    const row = await s.t.run((ctx) => ctx.db.query("work_email_codes").withIndex("by_user", (q) => q.eq("user_id", s.fresh)).first());
    expect(row!.attempts).toBe(1);
  });

  test("a code for one address does not open the account at another", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: "me@else.example" });
    await knownCode(s);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "123456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("an account that came into use after the code went out is not moved", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await s.t.run((ctx) => ctx.db.insert("team_memberships", { user_id: s.fresh, team_id: s.team, role: "member", joined_at: 2 } as any));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "123456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("two accounts in use at one address are never guessed between", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      const other = await ctx.db.insert("users", { email: MINE } as any);
      await ctx.db.insert("team_memberships", { user_id: other, team_id: s.team, role: "member", joined_at: 2 } as any);
    });
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "123456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });
});
