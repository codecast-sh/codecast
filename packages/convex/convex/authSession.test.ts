// What counts as signed in, on the real sign-in functions: a sign-in ends with its session, an emailed code is judged
// by its own address, and proving an address ends what the account handed out before (patches/convex-auth-session.mjs,
// lib/accountAccess.ts).
import { beforeAll, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { exportPKCS8, generateKeyPair } from "jose";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { emailProven } from "./lib/workDomain";
import { sha256Hex } from "./lib/hash";
import { purgeAccountPass } from "./accountDelete";

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  process.env.JWT_PRIVATE_KEY = await exportPKCS8(privateKey);
  process.env.CONVEX_SITE_URL ??= "https://example.test";
  process.env.SITE_URL ??= "https://example.test";
});

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const EMAIL = "ana@example.test";
const PASSWORD = "first " + "password";

async function world() {
  const t = convexTest(schema, allModules);
  const subjectOf = (token: string) => JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
  const signIn = async (params: Record<string, unknown>, provider: string | null = "password") => {
    const out: any = await t.action(api.auth.signIn, { ...(provider ? { provider } : {}), params });
    return out.tokens ? t.withIdentity({ subject: subjectOf(out.tokens.token) }) : null;
  };
  /** The reset code the person was mailed, as the library stores it. */
  const mailCode = (code: string) =>
    t.run(async (ctx) => {
      const account = await ctx.db.query("authAccounts").filter((q) => q.eq(q.field("providerAccountId"), EMAIL)).unique();
      await ctx.db.insert("authVerificationCodes", {
        accountId: account!._id, provider: "resend-otp-password-reset", code: await sha256Hex(code), expirationTime: Date.now() + 60_000, emailVerified: EMAIL,
      });
    });
  const first = (await signIn({ email: EMAIL, password: PASSWORD, flow: "signUp" }))!;
  return { t, signIn, mailCode, first };
}

const me = (as: any) => as.query(api.users.getCurrentUser, {});

describe("a sign-in ends with its session", () => {
  test("a token used after signing out names nobody, in a query, a mutation and an action", async () => {
    const { first, signIn } = await world();
    const other = (await signIn({ email: EMAIL, password: PASSWORD, flow: "signIn" }))!;
    expect((await me(first)).email).toBe(EMAIL);
    await first.action(api.auth.signOut, {});
    expect(await me(first)).toBeNull();
    expect(await first.query(api.auth.isAuthenticated, {})).toBe(false);
    await expect(first.mutation(api.apiTokens.createToken, { name: "t" })).rejects.toThrow();
    await expect(first.action(api.artifactsHttp.sourceForWeb, { slug: "x" })).resolves.toEqual({ error: "Not signed in" });
    // The other device's sign-in is its own.
    expect((await me(other)).email).toBe(EMAIL);
    expect(await other.action(api.artifactsHttp.sourceForWeb, { slug: "x" })).not.toEqual({ error: "Not signed in" });
  });

  test("resetting the password signs the other devices out", async () => {
    const { first, signIn, mailCode } = await world();
    await mailCode("ABC123");
    const reset = (await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" }))!;
    expect((await me(reset)).email).toBe(EMAIL);
    expect(await me(first)).toBeNull();
  });
});

describe("an emailed code", () => {
  test("entered with another address, or none, reads as a wrong code, and still works for its own", async () => {
    const { signIn, mailCode } = await world();
    await mailCode("ABC123");
    expect(await signIn({ code: "ZZZZZZ" }, null)).toBeNull();
    expect(await signIn({ code: "ABC123" }, null)).toBeNull();
    expect(await signIn({ code: "ABC123", email: "eve@example.test" }, null)).toBeNull();
    expect(await signIn({ code: "ABC123", email: EMAIL }, null)).toBeNull();
    expect(await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" })).not.toBeNull();
  });
});

describe("proving the address for the first time", () => {
  const handOut = (t: any, userId: any) =>
    t.run(async (ctx: any) => {
      await ctx.db.insert("api_tokens", { user_id: userId, token_hash: "h", name: "laptop", created_at: 1, last_used_at: 1 });
      await ctx.db.insert("mcp_grants", {
        user_id: userId, client_id: "c", client_name: "c", redirect_host: "h", scope: "s", created_at: 1,
        access_hash: "a", access_expires_at: 9e15, refresh_hash: "r", refresh_expires_at: 9e15,
      });
      await ctx.db.insert("phone_links", { user_id: userId, handle: "+15550001111", verified_at: 1, created_at: 1, updated_at: 1 });
    });
  const left = (t: any) =>
    t.run(async (ctx: any) => {
      const out: Record<string, number> = {};
      for (const table of ["api_tokens", "mcp_grants", "phone_links"]) out[table] = (await ctx.db.query(table).collect()).length;
      return out;
    });

  test("ends what the account handed out before, once", async () => {
    const { t, first, signIn, mailCode } = await world();
    const { _id } = await me(first);
    await handOut(t, _id);
    await mailCode("ABC123");
    const reset = (await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" }))!;
    expect(await left(t)).toEqual({ api_tokens: 0, mcp_grants: 0, phone_links: 0 });
    // A later reset, by the person now known to hold the address, leaves their machines signed in.
    expect((await me(reset)).email).toBe(EMAIL);
    await handOut(t, _id);
    await mailCode("DEF456");
    await signIn({ email: EMAIL, code: "DEF456", newPassword: "third " + "password", flow: "reset-verification" });
    expect(await left(t)).toEqual({ api_tokens: 1, mcp_grants: 1, phone_links: 1 });
  });

  for (const way of ["a reset code", "a code entered in the app"]) test(`forgets the refresh secrets of the sessions it ends, and no other, by ${way}`, async () => {
    const { t, first, signIn, mailCode } = await world();
    const { _id } = await me(first);
    await signIn({ email: EMAIL, password: PASSWORD, flow: "signIn" });
    const secrets = () => t.run(async (ctx) => (await ctx.db.query("refresh_secrets").collect()).map((r) => String(r.session_id)));
    const [entering, other] = await secrets();
    expect(other).toBeDefined();
    if (way === "a reset code") {
      await mailCode("ABC123");
      await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" });
    } else {
      await t.run(async (ctx) => void (await ctx.db.insert("work_email_codes", { user_id: _id, email: EMAIL, code_hash: await sha256Hex("123456"), attempts: 0, expires_at: Date.now() + 60_000 })));
      await first.mutation(api.teamDiscovery.confirmWorkEmailCode, { code: "123456" });
    }
    await wait(50);
    await t.finishInProgressScheduledFunctions();
    const left = await secrets();
    expect(left).toHaveLength(1);
    expect(left).not.toContain(other);
    // The session that entered the code goes on; a reset makes a new one.
    expect(left.includes(entering!)).toBe(way === "a code entered in the app");
  });

  test("in-app proof ends earlier sessions and grants only on a correct first code", async () => {
    const { t, first, signIn } = await world();
    const { _id } = await me(first);
    const other = (await signIn({ email: EMAIL, password: PASSWORD, flow: "signIn" }))!;
    await t.run((ctx) => ctx.db.insert("teams", {
      name: "Example", discoverable_domain: "example.test", invite_code: "EXAMPLE1", created_at: 1,
    }));
    const teams = () => first.query(api.teamDiscovery.teamsForMyDomain, {});
    expect((await teams())?.needs_proof).toBe(true);
    const issue = () => t.run(async (ctx) => {
      await ctx.db.insert("work_email_codes", {
        user_id: _id, email: EMAIL, code_hash: await sha256Hex("123456"), attempts: 0, expires_at: Date.now() + 60_000,
      });
    });
    await handOut(t, _id);
    await issue();
    const confirm = api.teamDiscovery.confirmWorkEmailCode;
    expect((await first.mutation(confirm, { code: "111111" })).proven).toBe(false);
    expect(await left(t)).toEqual({ api_tokens: 1, mcp_grants: 1, phone_links: 1 });
    expect(await first.mutation(confirm, { code: "123456" })).toEqual({ proven: true });
    expect(await left(t)).toEqual({ api_tokens: 0, mcp_grants: 0, phone_links: 0 });
    expect((await me(first))._id).toBe(_id);
    expect((await teams())?.teams.map((team) => team.name)).toEqual(["Example"]);
    expect(await me(other)).toBeNull();
    const later = (await signIn({ email: EMAIL, password: PASSWORD, flow: "signIn" }))!;
    await handOut(t, _id);
    await issue();
    expect(await later.mutation(confirm, { code: "123456" })).toEqual({ proven: true });
    expect(await left(t)).toEqual({ api_tokens: 1, mcp_grants: 1, phone_links: 1 });
    expect((await me(later)).email).toBe(EMAIL);
  });

  for (const [provider, emailVerified, count] of [
    ["google", undefined, 0],
    ["google", "someone@example.test", 0],
    ["google", EMAIL.toUpperCase(), 1],
    ["github", "someone@example.test", 0],
  ] as const) {
    test(`password reset with ${provider} verification ${emailVerified ?? "absent"} keeps grants only for a match`, async () => {
      const { t, first, signIn, mailCode } = await world();
      const { _id } = await me(first);
      await t.run((ctx) => ctx.db.insert("authAccounts", { userId: _id, provider, providerAccountId: "7", emailVerified }));
      await handOut(t, _id);
      await mailCode("ABC123");
      await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" });
      expect(await left(t)).toEqual({ api_tokens: count, mcp_grants: count, phone_links: count });
    });
  }

  test("leaves an account that signs in with GitHub alone", async () => {
    const { t, first, signIn, mailCode } = await world();
    const { _id } = await me(first);
    await t.run((ctx: any) => ctx.db.insert("authAccounts", { userId: _id, provider: "github", providerAccountId: "7" }));
    await handOut(t, _id);
    await mailCode("ABC123");
    await signIn({ email: EMAIL, code: "ABC123", newPassword: "second " + "password", flow: "reset-verification" });
    expect(await left(t)).toEqual({ api_tokens: 1, mcp_grants: 1, phone_links: 1 });
  });
});

test("an address Google does not vouch for is not proven by the sign-in", async () => {
  const t = convexTest(schema, allModules);
  const proven = (emailVerified?: string) =>
    t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { email: EMAIL } as any);
      await ctx.db.insert("authAccounts", { userId, provider: "google", providerAccountId: "1", ...(emailVerified ? { emailVerified } : {}) });
      return emailProven(ctx, (await ctx.db.get(userId))!);
    });
  expect(await proven()).toBe(false);
  expect(await proven(EMAIL)).toBe(true);
});

test("deleting an account ends its connected agents in the first pass", async () => {
  const { t, first } = await world();
  const { _id } = await me(first);
  await t.run(async (ctx) => {
    await ctx.db.insert("mcp_grants", {
      user_id: _id, client_id: "c", client_name: "c", redirect_host: "h", scope: "s", created_at: 1,
      access_hash: "a", access_expires_at: 9e15, refresh_hash: "r", refresh_expires_at: 9e15,
    });
    await purgeAccountPass(ctx as any, _id);
    expect(await ctx.db.query("mcp_grants").collect()).toEqual([]);
  });
});
