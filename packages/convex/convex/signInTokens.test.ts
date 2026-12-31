// Signing in, refreshing and signing out through the sign-in library as it is
// installed, with the key service signing and with the deployment's own key.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { exportJWK, exportPKCS8, generateKeyPair, importJWK, jwtVerify } from "jose";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { fakeKms, SIGN_KEY, type FakeKms } from "./keyService.testkit";
import { sha256Hex } from "./lib/hash";
import { ACCOUNT_CREATED, PASSWORD_CHANGED, SIGN_IN_UNAVAILABLE, signInUnavailable, needsPasswordSignIn } from "@codecast/shared/contracts/signIn";

setDefaultTimeout(60_000);
const SITE = "https://backend.example.test";
let kms: FakeKms;
let own: { publicKey: any };
const before = { ...process.env };
beforeEach(async () => {
  kms = fakeKms();
  const pair = await generateKeyPair("RS256", { extractable: true });
  own = pair;
  Object.assign(process.env, { CONVEX_SITE_URL: SITE, SITE_URL: "https://app.example.test", SIGN_IN_KEY_SOURCE: "kms", JWT_PRIVATE_KEY: await exportPKCS8(pair.privateKey), JWKS: JSON.stringify({ keys: [{ use: "sig", ...(await exportJWK(pair.publicKey)) }] }) });
});
afterEach(() => {
  kms.restore();
  for (const k of ["CONVEX_SITE_URL", "SITE_URL", "JWT_PRIVATE_KEY", "JWKS", "SIGN_IN_OLD_REFRESH_TOKENS"]) before[k] === undefined ? delete process.env[k] : (process.env[k] = before[k]);
});

type Tokens = { token: string; refreshToken: string };
const PASSWORD = "an invented password";
const start = () => convexTest(schema, allModules);
type T = ReturnType<typeof start>;
const signUp = async (t: T, email = "ana@example.test") =>
  ((await t.action(api.auth.signIn, { provider: "password", params: { email, password: PASSWORD, flow: "signUp" } })) as any).tokens as Tokens;
const refresh = async (t: T, refreshToken: string) => (await t.action(api.auth.signIn, { refreshToken })) as { tokens: Tokens | null } | null;
const verifiedByKms = async (token: string) =>
  (await jwtVerify(token, await importJWK(JSON.parse(process.env.SIGN_IN_JWKS!).keys[0], "RS256"), { issuer: `${SITE}/sign-in`, audience: "convex" })).payload;
/** What a copy of the database gives for a refresh row: the two ids. */
const asOld = (refreshToken: string) => refreshToken.split("|").slice(0, 2).join("|");
/** Make every refresh row look as it did before the change. */
const forgetHashes = (t: T) => t.run(async (ctx) => { for (const r of await ctx.db.query("refresh_secrets").collect()) await ctx.db.delete(r._id); });
const signs = () => kms.calls.filter((c) => c.action === "Sign").length;

test("the key service signs a sign-in and a refresh, for the issuer the backend is told of", async () => {
  delete process.env.JWT_PRIVATE_KEY; // the old key is not needed
  const t = start();
  const first = await signUp(t);
  const [, session] = first.refreshToken.split("|");
  const claims = await verifiedByKms(first.token);
  expect(claims.sub).toBe(`${(await t.run((ctx) => ctx.db.get(session as any)) as any).userId}|${session}`);
  expect(claims.exp! - claims.iat!).toBe(365 * 24 * 3600);
  expect(signs()).toBe(1);
  const next = (await refresh(t, first.refreshToken))!.tokens!;
  expect((await verifiedByKms(next.token)).sub).toBe(claims.sub);
  expect(signs()).toBe(2);
  const { default: authConfig } = await import("./auth.config"); // reads the address as it loads
  expect(authConfig.providers.map((p: any) => p.issuer ?? p.domain)).toContain(claims.iss);
  const published = await t.fetch("/.well-known/sign-in-keys.json");
  expect((await published.json()).keys[0].kid).toBe(SIGN_KEY);
});

test("without a key service the library signs as before, and the refresh token is a secret all the same", async () => {
  delete process.env.SIGN_IN_KEY_SOURCE;
  const t = start();
  const first = await signUp(t);
  await jwtVerify(first.token, own.publicKey, { issuer: SITE, audience: "convex" });
  expect(signs()).toBe(0);
  expect((await refresh(t, asOld(first.refreshToken)))!.tokens).toBeNull();
  expect((await refresh(t, first.refreshToken))!.tokens!.token).toBeTruthy();
});

test("nothing in the database refreshes a session, and trying does not end it", async () => {
  const t = start();
  const first = await signUp(t);
  const held = (await t.run((ctx) => ctx.db.query("refresh_secrets").collect()))[0];
  const ids = asOld(first.refreshToken);
  for (const forged of [ids, `${ids}|`, `${ids}|${held.hashes[0]}`, `${ids}|guess`, "x|y", ""]) {
    const answer = await refresh(t, forged).catch(() => ({ tokens: null }));
    expect(answer!.tokens).toBeNull();
  }
  expect(JSON.stringify(await t.run(async (ctx) => [await ctx.db.query("refresh_secrets").collect(), await ctx.db.query("authRefreshTokens").collect()]))).not.toContain(first.refreshToken.split("|")[2]);
  expect((await refresh(t, first.refreshToken))!.tokens).not.toBeNull();
});

test("a client that never got the answer asks again, with an old token and with a new one", async () => {
  const t = start();
  const first = await signUp(t);
  await forgetHashes(t);
  const old = asOld(first.refreshToken);
  await refresh(t, old); // the answer is lost
  const second = (await refresh(t, old))!.tokens!;
  await refresh(t, second.refreshToken); // lost again
  expect((await refresh(t, second.refreshToken))!.tokens).not.toBeNull();
});

test("tabs that send the same token, or one two turns old, all stay signed in", async () => {
  const t = start();
  const first = await signUp(t);
  const tabs = [(await refresh(t, first.refreshToken))!.tokens!, (await refresh(t, first.refreshToken))!.tokens!, (await refresh(t, first.refreshToken))!.tokens!];
  for (const tab of tabs) expect((await refresh(t, tab.refreshToken))!.tokens).not.toBeNull();
  expect((await refresh(t, first.refreshToken))!.tokens).not.toBeNull();
});

test("an old token counts until its session has used a new one, then for two minutes, and for no row that has a hash", async () => {
  const t = start();
  const first = await signUp(t);
  await forgetHashes(t);
  const old = asOld(first.refreshToken);
  const second = (await refresh(t, old))!.tokens!;
  expect((await refresh(t, asOld(second.refreshToken)))!.tokens).toBeNull(); // its row has a hash
  const third = (await refresh(t, second.refreshToken))!.tokens!;
  expect((await refresh(t, old))!.tokens).not.toBeNull(); // another tab, at the same moment
  await t.run(async (ctx) => { for (const r of await ctx.db.query("refresh_secrets").collect()) if (r.used_at) await ctx.db.patch(r._id, { used_at: r.used_at - 121_000 }); });
  expect((await refresh(t, old))!.tokens).toBeNull();
  expect((await refresh(t, third.refreshToken))!.tokens).not.toBeNull();
});

test("on the chosen day old tokens are refused, new ones not, and the count says how many that is", async () => {
  const t = start();
  await signUp(t, "away@example.test").then(() => forgetHashes(t));
  await signUp(t, "given@example.test");
  const here = await signUp(t, "here@example.test");
  await refresh(t, here.refreshToken);
  expect(await t.action(internal.refreshSecrets.countOld, {})).toEqual({ old: 1, old_seen_7_days: 1, old_seen_30_days: 1, old_seen_90_days: 1, given: 1, moved: 1 });
  process.env.SIGN_IN_OLD_REFRESH_TOKENS = "refuse";
  const away = await t.run(async (ctx) => { const r = (await ctx.db.query("authRefreshTokens").collect())[0]; return `${r._id}|${r.sessionId}`; });
  expect((await refresh(t, away))!.tokens).toBeNull();
  expect((await refresh(t, here.refreshToken))!.tokens).not.toBeNull();
});

const email = "ana@example.test";
const passwordSignIn = (t: T, password: string) =>
  t.action(api.auth.signIn, { provider: "password", params: { email, password, flow: "signIn" } });

test("empty requests, invalid credentials and repeated bad codes never sign", async () => {
  const t = start();
  await expect(t.action(api.auth.signIn, {})).rejects.toThrow();
  expect(signs()).toBe(0);
  await signUp(t);
  for (let i = 0; i < 12; i++) {
    await expect(passwordSignIn(t, "wrong password")).rejects.toThrow();
    await expect(t.action(api.auth.signIn, { provider: "password", params: {
      email, flow: "reset-verification", code: "BAD123", newPassword: PASSWORD,
    } })).rejects.toThrow();
  }
  expect(signs()).toBe(1);
});

test("when the second Sign fails after reset, the code is spent and the new password works", async () => {
  const t = start();
  const first = await signUp(t);
  const code = "ABC123";
  await t.run(async (ctx) => {
    const account = await ctx.db.query("authAccounts").unique();
    await ctx.db.insert("authVerificationCodes", {
      accountId: account!._id, provider: "resend-otp-password-reset", code: await sha256Hex(code),
      expirationTime: Date.now() + 60_000, emailVerified: email,
    });
  });
  const newPassword = "another invented password";
  const reset = () => t.action(api.auth.signIn, { provider: "password", params: {
    email, flow: "reset-verification", code, newPassword,
  } });
  expect(signs()).toBe(1);
  kms.fail = () => new Response("{}", { status: 400 });
  const error = await reset().catch((error) => error);
  expect(signs()).toBe(2);
  expect(signInUnavailable(error)).toBe(PASSWORD_CHANGED);
  expect(needsPasswordSignIn(signInUnavailable(error))).toBe(true);
  kms.fail = undefined;
  expect(await t.run((ctx) => ctx.db.query("authVerificationCodes").collect())).toEqual([]);
  expect((await refresh(t, first.refreshToken))!.tokens).toBeNull();
  await expect(reset()).rejects.toThrow();
  await expect(passwordSignIn(t, PASSWORD)).rejects.toThrow();
  expect(signs()).toBe(2);
  expect((await passwordSignIn(t, newPassword) as any).tokens.token).toBeTruthy();
});

test("a signing outage distinguishes completed registration from sign-in and keeps refresh recoverable", async () => {
  const t = start();
  const first = await signUp(t);
  kms.fail = () => Response.json({ Signature: "!" });
  await expect(signUp(t, "ben@example.test")).rejects.toMatchObject({ data: ACCOUNT_CREATED });
  kms.fail = () => new Response("{}", { status: 503 });
  await expect(passwordSignIn(t, PASSWORD)).rejects.toMatchObject({ data: SIGN_IN_UNAVAILABLE });
  // The client does `const { tokens } = answer`: a TypeError, which it retries and which signs nobody out.
  expect(await refresh(t, first.refreshToken)).toBeNull();
  kms.fail = undefined;
  expect((await refresh(t, first.refreshToken))!.tokens).not.toBeNull();
});

test("a public key that is not the signing key's signs nobody in, and a setting it does not know is no quiet return to the old key", async () => {
  const t = start();
  await signUp(t);
  const right = process.env.SIGN_IN_JWKS!;
  const other = await exportJWK((await generateKeyPair("RS256")).publicKey);
  for (const wrong of ["", "not json", JSON.stringify({ keys: [{ ...other, kid: SIGN_KEY }] })]) {
    process.env.SIGN_IN_JWKS = wrong;
    await expect(passwordSignIn(t, PASSWORD)).rejects.toMatchObject({ data: SIGN_IN_UNAVAILABLE });
    expect((await t.action(internal.connectionKeyRotation.keyServiceCheck, {})).ok).toBe(false);
  }
  process.env.SIGN_IN_JWKS = right;
  process.env.SIGN_IN_KEY_SOURCE = "KMS ";
  await expect(passwordSignIn(t, PASSWORD)).rejects.toMatchObject({ data: SIGN_IN_UNAVAILABLE });
  delete process.env.SIGN_IN_KEY_SOURCE;
  expect(await t.action(internal.connectionKeyRotation.keyServiceCheck, {})).toEqual({ ok: true, checked: ["vault", "sign-in"] });
});

test("signing out forgets the session's hashes", async () => {
  const t = start();
  const first = await signUp(t);
  const subject = (await verifiedByKms(first.token)).sub!;
  await t.withIdentity({ subject }).action(api.auth.signOut, {});
  await t.finishInProgressScheduledFunctions();
  await new Promise((r) => setTimeout(r, 50));
  await t.finishInProgressScheduledFunctions();
  expect(await t.run((ctx) => ctx.db.query("refresh_secrets").collect())).toEqual([]);
  expect((await refresh(t, first.refreshToken))!.tokens).toBeNull();
});

test("emergency sign-out revokes existing reads and writes but preserves a later sign-in for the same user", async () => {
  const t = start();
  delete process.env.SIGN_IN_KEY_SOURCE;
  const first = await signUp(t);
  const claims = (await jwtVerify(first.token, own.publicKey)).payload;
  const old = t.withIdentity({ subject: claims.sub!, issuer: claims.iss! });
  await old.mutation(api.users.updateProfile, { bio: "before" });
  expect(await old.query(api.users.getCurrentUser, {})).toMatchObject({ bio: "before" });
  const before = await t.run(async (ctx) => (await ctx.db.query("authSessions").first())!._creationTime + 1);
  process.env.SIGN_IN_KEY_SOURCE = "kms";
  const later = (await t.action(api.auth.signIn, { provider: "password", params: { email: "ana@example.test", password: PASSWORD, flow: "signIn" } }) as any).tokens;
  const subject = (await verifiedByKms(later.token)).sub!;
  const current = t.withIdentity({ subject });
  // An empty question reaches validation only after the action checks the session.
  const ask = { conversation_id: "unused", question: "" };
  expect(await t.action(internal.endSessions.run, { dry: false, before })).toMatchObject({ done: true, rows: { authSessions: 1 } });
  expect(await old.query(api.users.getCurrentUser, {})).toBeNull();
  expect(await old.query(api.auth.isAuthenticated, {})).toBe(false);
  await expect(old.action(api.sessionAsk.askFromWeb, ask)).rejects.toMatchObject({ data: { code: "UNAUTHENTICATED" } });
  await expect(current.action(api.sessionAsk.askFromWeb, ask)).rejects.toMatchObject({ data: { code: "INVALID" } });
  await expect(old.mutation(api.users.updateProfile, { bio: "revoked" })).rejects.toThrow("Not authenticated");
  expect(await current.query(api.users.getCurrentUser, {})).toMatchObject({ bio: "before" });
  await current.mutation(api.users.updateProfile, { bio: "after" });
  expect(await current.query(api.users.getCurrentUser, {})).toMatchObject({ bio: "after" });
});

test("missing and mismatched legacy refresh rows cannot end the named session", async () => {
  const t = start();
  const first = await signUp(t);
  const other = await signUp(t, "ben@example.test");
  await forgetHashes(t);
  const [row] = other.refreshToken.split("|");
  const [, session] = first.refreshToken.split("|");
  const wrong = `${row}|${session}`;
  expect((await refresh(t, wrong))!.tokens).toBeNull();
  await t.run(async (ctx) => { await ctx.db.delete(row as any); });
  expect((await refresh(t, wrong))!.tokens).toBeNull();
  expect((await refresh(t, asOld(first.refreshToken)))!.tokens).not.toBeNull();
});

test("a malformed matching public key leaves the same refresh token usable after repair", async () => {
  const t = start();
  const first = await signUp(t);
  const right = process.env.SIGN_IN_JWKS!;
  const broken = JSON.parse(right);
  delete broken.keys[0].n;
  process.env.SIGN_IN_JWKS = JSON.stringify(broken);
  expect(await refresh(t, first.refreshToken)).toBeNull();
  process.env.SIGN_IN_JWKS = right;
  expect((await refresh(t, first.refreshToken))!.tokens).not.toBeNull();
});
