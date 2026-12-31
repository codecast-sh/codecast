import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { fakeKms, type FakeKms } from "./keyService.testkit";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
let kms: FakeKms;
beforeEach(() => { kms = fakeKms(); process.env.SIGN_IN_KEY_SOURCE = "kms"; });
afterEach(() => kms.restore());

const start = () => convexTest(schema, allModules);
type T = ReturnType<typeof start>;
const signUp = async (t: T, email: string) => ((await t.action(api.auth.signIn, { provider: "password", params: { email, password: "an invented password", flow: "signUp" } })) as any).tokens.refreshToken as string;
const refreshes = async (t: T, refreshToken: string) => ((await t.action(api.auth.signIn, { refreshToken })) as any).tokens !== null;
const count = (t: T, name: any) => t.run(async (ctx) => (await ctx.db.query(name).collect()).length);

test("counts by default, then ends every session and refresh token and leaves API tokens", async () => {
  const t = start();
  const [ana, ben] = [await signUp(t, "ana@example.test"), await signUp(t, "ben@example.test")];
  await t.run(async (ctx) => {
    const user_id = (await ctx.db.query("users").first())!._id;
    const session = (await ctx.db.query("authSessions").first())!._id;
    // More than two pages of one session's refresh tokens.
    for (let i = 0; i < 450; i++) await ctx.db.insert("authRefreshTokens", { sessionId: session, expirationTime: 1 });
    await ctx.db.insert("api_tokens", { user_id, token_hash: "h", name: "cli", created_at: 1, last_used_at: 1 });
  });
  await new Promise((r) => setTimeout(r, 5));
  const dry = await t.action(internal.endSessions.run, {});
  expect(dry).toMatchObject({ dry: true, done: true, rows: { authSessions: 2, authRefreshTokens: 452, refresh_secrets: 2 } });
  expect(dry.rows.api_tokens).toBeUndefined();
  expect(await count(t, "authSessions")).toBe(2);
  const cem = await signUp(t, "cem@example.test"); // signed in after the count
  expect(await t.action(internal.endSessions.run, { dry: false, before: dry.before })).toEqual({ ...dry, dry: false });
  expect([await refreshes(t, ana), await refreshes(t, ben), await refreshes(t, cem)]).toEqual([false, false, true]);
  expect(await count(t, "api_tokens")).toBe(1);
  expect((await t.action(internal.endSessions.run, { dry: false, before: dry.before })).rows).toEqual({ authSessions: 0, authRefreshTokens: 0, refresh_secrets: 0 });
  // Everyone can sign in again.
  expect(((await t.action(api.auth.signIn, { provider: "password", params: { email: "ana@example.test", password: "an invented password", flow: "signIn" } })) as any).tokens).not.toBeNull();
  await new Promise((r) => setTimeout(r, 5));
  expect((await t.action(internal.endSessions.run, { dry: false, api_tokens: true })).rows.api_tokens).toBe(1);
  expect(await count(t, "api_tokens")).toBe(0);
  await expect(t.action(internal.endSessions.run, { before: Date.now() + 60_000 })).rejects.toThrow("has passed");
});
